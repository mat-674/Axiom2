import test from 'node:test';
import assert from 'node:assert/strict';
import { quickChats } from '../src/lib/mobile-chats.ts';
import type { Directory } from '../src/lib/device-protocol.ts';
import type { Row } from '../src/lib/messages.ts';
import { prepareTimeline, timeline } from '../src/lib/activity.ts';
import { markdown } from '../src/lib/markdown.ts';

test('quick access: resume the last live chat, show active work and mix projects without scanning disk history', () => {
  const files = Array.from({ length: 5000 }, (_, i) => ({ file: `${i}`, title: `saved ${i}` }));
  const list: Directory = [
    { id: 'a', name: 'one', chats: files },
    {
      id: 'b',
      name: 'two',
      chats: [
        { id: '2', title: 'two' },
        { id: '3', title: 'three', indicator: 'running' },
      ],
    },
    {
      id: 'c',
      name: 'three',
      chats: [
        { id: '4', title: 'four', indicator: 'waiting' },
        { file: '0', title: 'other' },
      ],
    },
  ];
  Object.defineProperty(files, 100, {
    get() {
      throw Error('unnecessary disk session lookup');
    },
  });
  const result = quickChats(list, '4');
  assert.deepEqual(
    result.map(({ chat }) => chat.title),
    ['four', 'three', 'saved 0', 'two', 'saved 1', 'other'],
  );
  assert.equal(quickChats(list, 'unknown', 1)[0].chat.id, '3');
  assert.deepEqual(quickChats([], '4'), []);
  assert.equal(quickChats([list[0]], '').length, 6);
});

test('stream windows match the full grouping including tool batches, thought tails and prepended pages', () => {
  const call = (id: string, batch: string): Row => ({
    kind: 'tool',
    text: 'result',
    tool: { id, batch, state: 'failed', args: {}, name: 'read' },
  });
  const rows: Row[] = [
    { kind: 'user', text: 'start' },
    call('a', 'batch'),
    { kind: 'assistant', text: 'text' },
    call('b', 'batch'),
    { kind: 'thinking', text: 'step 1' },
    call('c', 'second'),
    { kind: 'thinking', text: 'step 2' },
    { kind: 'assistant', text: 'first' },
    { kind: 'thinking', text: 'step 3' },
    { kind: 'assistant', text: 'end' },
  ];
  for (let split = 0; split <= rows.length; split++) {
    const history = rows.slice(0, split);
    const prepared = prepareTimeline(history, 120);
    const before = prepared([]).slice(0);
    for (let i = split; i <= rows.length; i++) {
      const stream = rows.slice(split, i);
      const expected = timeline(history, stream, 120);
      const actual = prepared(stream);
      assert.equal(actual.length, expected.length);
      for (let first = 0; first <= actual.length; first++)
        assert.deepEqual(actual.slice(first), expected.slice(first));
    }
    assert.deepEqual(prepared([]).slice(0), before);
    if (history.length) assert.equal(prepared([{ kind: 'assistant', text: 'delta' }]).slice(0)[0], before[0]);
  }
});

test('code tools keep a single escaped copy of the source; desktop markup stays plain', () => {
  const text = '```<svg/onload=alert(0)>\n</code><img src=x>\n```';
  const result = markdown(text, true);
  assert.doesNotMatch(result, /<(svg|img)\b/i);
  assert.equal(result.match(/&lt;img/g)?.length, 1);
  assert.match(result, /aria-label="Скопировать код"/);
  assert.doesNotMatch(markdown(text), /<button/);
});
