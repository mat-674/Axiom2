import { strict as assert } from 'node:assert';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { promptContent } from '../src/lib/attachments.ts';
import { timeline } from '../src/lib/activity.ts';
import type { Row } from '../src/lib/messages.ts';
import type { Directory, Manifest } from '../src/lib/device-protocol.ts';
import {
  blockSize,
  digest,
  SyncReader,
  SyncSource,
  validDirectory,
  validManifest,
  type Snapshot,
} from '../src/lib/device-sync.ts';

const list: Directory = [{ id: 'project', name: 'test', chats: [{ id: 'one', title: 'first' }] }];
const rows = (n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({ kind: 'assistant', text: `reply ${i}` }));
function client(source: SyncSource, cache = new Map<string, string>(), index = new Map<string, string>()) {
  const requests: string[] = [],
    snapshots: Snapshot[] = [],
    errors: string[] = [];
  const reader = new SyncReader(
    { get: async (hash) => cache.get(hash), put: (hash, data) => cache.set(hash, data) },
    (hash) => requests.push(hash),
    (v) => snapshots.push(v),
    (error) => errors.push(error),
    index,
  );
  async function flush() {
    // Complete windows in reverse order, including requests deferred on a cache hit.
    for (let i = 0; i < 200; i++) {
      await setImmediate();
      if (!requests.length) {
        if (snapshots.length || errors.length) return;
        continue;
      }
      assert.ok(requests.length <= 3);
      while (requests.length) {
        const hash = requests.pop()!;
        assert.ok(await reader.receive(hash, source.get(hash)!));
      }
      await setImmediate();
      if (!requests.length) return;
    }
    assert.fail('sync did not settle');
  }
  return { reader, requests, snapshots, errors, cache, index, flush };
}

test('a cold catalog fits many packets; history starts with the tail and prepends stable rows', async () => {
  const directory: Directory = Array.from({ length: 34 }, (_, p) => ({
    id: `p${p}`,
    name: `project ${p}`,
    chats: Array.from({ length: 260 }, (_, i) => ({
      file: `${i}.jsonl`,
      title: `Сохранённый разговор ${i}`,
    })),
  }));
  const source = new SyncSource(),
    c = client(source);
  const history = rows(205);
  c.reader.update(await source.snapshot(directory, []));
  await c.flush();
  assert.deepEqual(c.snapshots.at(-1)?.list, directory);
  assert.equal(c.cache.size, 0);
  const manifest = await source.snapshot(directory, history);
  assert.ok(manifest.catalog.length > 10);
  c.reader.update(manifest);
  await c.flush();
  const tail = c.snapshots.at(-1)!;
  assert.deepEqual(tail.rows, history.slice(160));
  assert.equal(tail.offset, 160);
  assert.equal(c.cache.size, 2);
  const last = timeline(tail.rows, [], tail.offset).at(-1)?.key;
  for (let i = 0; i < 2; i++) {
    const loading = c.reader.earlier();
    await c.flush();
    await loading;
  }
  const full = c.snapshots.at(-1)!;
  assert.deepEqual(full.rows, history);
  assert.equal(full.offset, 0);
  assert.equal(timeline(full.rows, [], full.offset).at(-1)?.key, last);
  assert.deepEqual(c.errors, []);
  c.reader.update(await source.snapshot(directory, [...history, { kind: 'user', text: 'next' }]));
  await setImmediate();
  assert.equal(c.requests.length, 1);
  assert.equal(source.get(manifest.history.at(-1)![0]), undefined);
  await c.flush();
  assert.equal(c.snapshots.at(-1)?.rows.length, 206);
  c.reader.update(await source.snapshot([], []));
  await c.flush();
  assert.deepEqual(c.snapshots.at(-1), { list: [], rows: [], offset: 0 });
});

test('reconnecting the same chat revalidates the visible history without dropping older pages', async () => {
  const source = new SyncSource();
  const previous = client(source);
  const history = rows(202);
  previous.reader.update(await source.snapshot(list, history));
  await previous.flush();
  const loading = previous.reader.earlier();
  await previous.flush();
  await loading;
  const visible = previous.snapshots.at(-1)!;
  assert.equal(visible.offset, 80);
  previous.reader.close();
  history[83] = { kind: 'assistant', text: 'updated' };
  const next = client(source, previous.cache);
  next.reader.update(await source.snapshot(list, history), visible.rows.length);
  await next.flush();
  assert.equal(next.snapshots.at(-1)?.offset, visible.offset);
  assert.deepEqual(next.snapshots.at(-1)?.rows, history.slice(80));
});

test('sanitize before splitting; long Unicode and nested JSON escape sequences survive exactly', async () => {
  const source = new SyncSource(),
    c = client(source);
  const secret = 'never-copy-this';
  const prompt = promptContent(
    'visible',
    [{ type: 'text', name: 'test', size: 10, text: secret.repeat(2500) }],
    false,
  );
  const long = '🚀'.repeat(blockSize * 2) + '"<&>\n\\конец';
  const m = await source.snapshot(list, [
    { kind: 'user', text: prompt.message, images: [secret] },
    {
      kind: 'tool',
      text: long,
      tool: { batch: 'one', name: 'read', args: { secret }, id: 'tool', state: 'done' },
    },
  ]);
  for (const hash of m.history.flat()) {
    const data = source.get(hash)!;
    assert.ok(data.length <= blockSize && !data.includes(secret));
    assert.equal(new TextDecoder().decode(new TextEncoder().encode(data)), data);
  }
  c.reader.update(m);
  await c.flush();
  const result = c.snapshots.at(-1)!;
  assert.equal(result.rows[0].text, 'visible\n[Вложения на устройстве]');
  assert.equal(result.rows[1].text, long);
  assert.deepEqual(result.rows[1].tool?.args, {});
  assert.equal(JSON.stringify([...c.cache.values()]).includes(secret), false);
});

test('cache verification, network corruption, late packets and changed manifests', async () => {
  const source = new SyncSource(),
    a = client(source);
  const first = await source.snapshot(list, rows(80));
  a.reader.update(first);
  await a.flush();
  const hash = first.history[0][0];
  a.cache.set(hash, 'different data');
  const b = client(source, a.cache, a.index);
  b.reader.update(first);
  // SubtleCrypto may complete on a worker thread after several event-loop turns.
  for (let i = 0; i < 100 && !b.requests.length; i++) await delay(5);
  assert.deepEqual(b.requests, [hash]);
  b.requests.pop();
  assert.equal(await b.reader.receive(hash, 'bad packet'), false);
  assert.deepEqual(b.requests, [hash]);
  assert.equal(b.snapshots.length, 0);
  await b.flush();
  assert.equal(b.cache.get(hash), source.get(hash));
  const stale = await source.snapshot(list, [{ kind: 'user', text: 'abandoned' }]);
  b.reader.update(stale);
  await setImmediate();
  const old = b.requests.pop()!,
    data = source.get(old)!;
  b.reader.update(await source.snapshot(list, [{ kind: 'user', text: 'current' }]));
  assert.equal(await b.reader.receive(old, data), false);
  await b.flush();
  assert.equal(b.snapshots.at(-1)?.rows[0].text, 'current');
  assert.equal(b.cache.has(old), false);
  b.reader.update(await source.snapshot(list, rows(5)));
  await setImmediate();
  const expired = b.requests.pop()!;
  b.reader.tick(Date.now() + 6000);
  assert.deepEqual(b.requests, [expired]);
  b.reader.close();
  assert.equal(await b.reader.receive(expired, source.get(expired)!), false);
  assert.equal(b.snapshots.length, 2);
});

test('invalid directories, manifests and well-hashed malformed rows never reach the UI', async () => {
  const bad = ['../chat.jsonl', 'C:\\profile\\chat.jsonl', '/etc/passwd', ''];
  for (const file of bad)
    assert.ok(!validDirectory([{ id: 'project', name: 'test', chats: [{ file, title: 'unsafe' }] }]));
  assert.equal(validDirectory([...list, ...list]), false);
  assert.equal(validDirectory([{ ...list[0], chats: [{ id: 'x', file: 'x.jsonl', title: 'x' }] }]), false);
  const catalog = [await digest('[]')];
  for (const v of [
    { catalog: [], history: [] },
    { catalog, history: [[]] },
    { catalog, history: [['x']] },
    { catalog, history: Array(2048).fill(catalog) },
  ])
    assert.ok(!validManifest(v as Manifest));
  const source = new SyncSource(),
    c = client(source);
  const data = JSON.stringify([{ kind: 'user', text: 'unsafe', images: ['private'] }]);
  const hash = await digest(data);
  c.reader.update({ catalog, history: [[hash]] });
  await c.reader.receive(catalog[0], '[]');
  await c.reader.receive(hash, data);
  assert.equal(c.snapshots.length, 0);
  assert.equal(c.errors.length, 1);
});
