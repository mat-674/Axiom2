import { strict as assert } from 'node:assert';
import test from 'node:test';
import { attach, promptContent } from '../src/lib/attachments.ts';
import { uploadFiles, Uploads, type Part } from '../src/lib/device-attachments.ts';
import { eventStream } from '../src/lib/event-stream.ts';
import { digest } from '../src/lib/device-sync.ts';

const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
test('multi-packet attachments: scope, integrity, exact image, size and model checks', async () => {
  const files = await attach(
    [],
    [
      new File(['<'.repeat(100000) + '🚀'], 'описание.txt'),
      new File([png, new Uint8Array(900000)], 'photo.png'),
    ],
    true,
  );
  const queue = new Uploads();
  const packets: Part[] = [];
  const upload = await uploadFiles(files, async (part) => {
    assert.ok(Buffer.byteLength(JSON.stringify(part).replaceAll('<', '\\u003c')) < 768 * 1024 - 1024);
    packets.push(part);
  });
  assert.ok(packets.length > 3);
  const add = (part: Part) => queue.add('client', 'chat', part);
  const get = () => queue.take('client', 'chat', upload, true);
  assert.throws(() => add(packets[1]));
  packets.forEach(add);
  await assert.rejects(queue.take('other', 'chat', upload, true));
  await assert.rejects(queue.take('client', 'other', upload, true));
  assert.deepEqual(await get(), files);
  await assert.rejects(get());
  packets.forEach(add);
  await assert.rejects(queue.take('client', 'chat', upload, false), /изображений/);
  packets.forEach(add);
  queue.prune(() => false);
  await assert.rejects(get());
  packets.forEach(add);
  queue.prune(() => true, Date.now() + 91000);
  await assert.rejects(get());
  add({ ...packets[0], data: 'changed' });
  await assert.rejects(get());
  for (const f of [
    { name: '../secret', type: 'text', text: 'a' },
    { name: 'image.png', type: 'image', data: btoa('not an image') },
    { name: 'a.txt', type: 'text', size: 1, text: 'a'.repeat(262145) },
    { name: 'a.txt', type: 'text', text: '%PDF-1.6' },
  ]) {
    const data = JSON.stringify([f]);
    const hash = await digest(data);
    add({ data, upload: hash, index: 0 });
    await assert.rejects(queue.take('client', 'chat', hash, true));
  }
  assert.ok(promptContent('', files, true).message.includes('photo.png'));
});

test('ordered IPC: Unicode boundaries, delayed last frame, malformed frame and recovery', () => {
  const events: object[] = [];
  let failures = 0;
  const receive = eventStream<object>(
    (e) => events.push(e),
    () => failures++,
  );
  const value = { kind: 'message', data: 'Я🚀'.repeat(19000) + '\n<test>' };
  const raw = Buffer.from(JSON.stringify(value));
  for (let i = 0; i < raw.length; i += 6000) {
    assert.equal(events.length, 0);
    const part = { fragment: raw.subarray(i, i + 6000).toString('base64'), last: i + 6000 >= raw.length };
    assert.ok(JSON.stringify(part).length < 8192);
    receive(part);
  }
  receive({ fragment: '!', last: true });
  receive({ kind: 'state' });
  assert.deepEqual(events, [value, { kind: 'state' }]);
  assert.equal(failures, 1);
});
