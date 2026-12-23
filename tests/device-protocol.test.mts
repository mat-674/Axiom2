import { strict as assert } from 'node:assert';
import test from 'node:test';
import type { Chat } from '../src/lib/chat.svelte.ts';
import { promptContent } from '../src/lib/attachments.ts';
import { RejectedCommand } from '../src/lib/rpc.ts';
import { answerFields, chatView, Commands, rowsForWire, validView, WatchMenu } from '../src/lib/device-protocol.ts';

const hidden = 'not-for-a-connected-device';
const model = {
  provider: 'fixture',
  id: 'm',
  name: 'Model',
  api: 'test',
  input: ['text'],
  headers: { authorization: hidden },
  baseUrl: hidden,
};
const chat = {
  title: 'test',
  ready: true,
  phase: '',
  error: '',
  level: 'off',
  levels: ['off'],
  draft: hidden,
  attachments: [hidden],
  queued: [promptContent('next', [{ type: 'text', name: 'file', size: 10, text: hidden }], false).message],
  streaming: [],
  rows: [
    {
      kind: 'user',
      text: promptContent('visible', [{ type: 'text', name: 'test', size: 10, text: hidden }], false).message,
      images: [hidden],
    },
    {
      kind: 'tool',
      text: 'result',
      tool: { name: 'read', id: 'call', batch: 'one', args: { path: hidden }, state: 'done' },
    },
  ],
  commands: [{ name: 'hello', source: 'extension', sourceInfo: { source: hidden } }],
  dialogs: [{ id: 'question', method: 'confirm', message: 'ask', private: hidden }],
  stats: { sessionFile: hidden, cost: 0, tokens: { total: 42, other: hidden } },
  usage: { totalTokens: 42, extra: hidden, cost: { total: 0, other: hidden } },
  model,
  models: [model],
} as unknown as Chat;

test('device snapshots use allowlists, not the native Pi event or local editor', () => {
  const read = chatView(chat, false),
    control = chatView(chat, true);
  for (const view of [read, control]) {
    const json = JSON.stringify(view);
    assert.ok(!json.includes(hidden));
    assert.ok(json.includes('visible') && json.includes('result'));
    assert.ok(validView(JSON.parse(json)));
  }
  assert.deepEqual(read.queued, ['next']);
  assert.deepEqual(read.commands, []);
  assert.deepEqual(read.models, []);
  assert.deepEqual(read.dialogs, []);
  assert.equal(control.dialogs[0].id, 'question');
  assert.equal(control.models[0].id, 'm');
  assert.equal(
    validView({ ...read, rows: [{ kind: 'user', text: '', images: ['https://example.org/'] }] }),
    false,
  );
  assert.equal(validView({ ...read, stats: { cost: 'bad' } as unknown as Chat['stats'] }), false);
  assert.equal(validView({ ...read, commands: [null] as unknown as Chat['commands'] }), false);
  const bounded = rowsForWire(Array.from({ length: 300 }, (_, i) => ({ kind: 'note', text: String(i) })));
  assert.equal(bounded.length, 181);
  assert.equal(bounded.at(-1)?.text, '299');
});

test('streaming skips only a menu acknowledged on the current watch', () => {
  const menu = new WatchMenu();
  assert.equal(menu.reuse(chat, 1), false);
  assert.equal(menu.reuse(chat, 2), false);
  menu.ack(1);
  assert.ok(menu.reuse(chat, 3));
  const compact = chatView(chat, true, true, true);
  assert.ok(validView(compact));
  assert.deepEqual(compact.commands, []);
  assert.deepEqual(compact.models, []);
  assert.equal(compact.model?.id, 'm');
  assert.equal(compact.dialogs[0].id, 'question');
  const changed = { ...chat, commands: [] } as unknown as Chat;
  assert.equal(menu.reuse(changed, 4), false);
  menu.ack(3);
  assert.equal(menu.reuse(changed, 5), false);
  menu.ack(5);
  assert.ok(menu.reuse(changed, 6));
  assert.equal(menu.reuse({ ...changed, models: [] } as unknown as Chat, 7), false);
  assert.equal(new WatchMenu().reuse(chat, 1), false);
});

test('Pi image resize and omission notes do not expose accompanying text files', () => {
  const hints =
    '[Image: original 4032x3024, displayed at 1200x900. Multiply coordinates by 3.36 to map to original image.]\n[Image omitted: could not be resized below the inline image size limit.]';
  const text = chat.rows[0].text + '\n\n' + hints;
  const view = chatView({ ...chat, rows: [{ kind: 'user', text }], queued: [text] }, true);
  assert.ok(!JSON.stringify(view).includes(hidden));
  assert.ok(view.rows[0].text.includes(hints));
});

test('a reply cannot substitute a Pi RPC command or an unknown option', () => {
  assert.deepEqual(answerFields('confirm', undefined, { confirmed: true, type: 'other', id: 'other' }), {
    confirmed: true,
  });
  assert.deepEqual(answerFields('select', ['one'], { value: 'one', command: 'other' }), { value: 'one' });
  assert.throws(() => answerFields('select', ['one'], { value: 'two' }));
  assert.throws(() => answerFields('confirm', undefined, { value: 'yes' }));
  assert.throws(() => answerFields('input', undefined, { value: 'x'.repeat(64001) }));
});

test('in-flight commands and their outcomes are idempotent and scoped to the paired key', async () => {
  const commands = new Commands(),
    id = crypto.randomUUID();
  let calls = 0;
  const run = async () => {
    calls++;
    return 'session';
  };
  const first = commands.once('one', id, run, 0);
  assert.equal(commands.once('one', id, run, 1000), first);
  assert.deepEqual(await first, { kind: 'ack', id, chat: 'session' });
  assert.equal(commands.once('one', id, run, 60000), first);
  assert.equal(calls, 1);
  await commands.once('two', id, run, 60001);
  assert.equal(calls, 2);
  await commands.once('one', id, run, 360001);
  assert.equal(calls, 3);
  const fail = crypto.randomUUID();
  const result = await commands.once('one', fail, async () => {
    throw Error('rejected');
  });
  assert.deepEqual(result, { kind: 'ack', id: fail, error: 'rejected' });
  assert.deepEqual(await commands.once('one', fail, run), result);
  const preflight = crypto.randomUUID();
  const rejected = await commands.once('one', preflight, async () => {
    throw new RejectedCommand('Not accepted');
  });
  assert.deepEqual(rejected, { kind: 'ack', id: preflight, error: 'Not accepted', rejected: true });
  assert.equal(calls, 3);
  assert.throws(() => commands.once('one', 'not-an-id', run));
});
