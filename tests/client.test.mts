import test from 'node:test';
import assert from 'node:assert/strict';
import { Rpc, type Wire } from '../src/lib/rpc.ts';
import { promptText, Transcript } from '../src/lib/messages.ts';
import { batchLabel, timeline } from '../src/lib/activity.ts';
import { markdown, markdownBlocks } from '../src/lib/markdown.ts';
import { jsonServers, localServer } from '../src/lib/mcp.ts';

test('correlates reordered responses; prompts handled by an extension need no run', async () => {
  const written: Wire[] = [];
  const rpc = new Rpc(async (record) => {
    written.push(record);
  });
  const first = rpc.call('prompt', { message: '/demo' });
  const second = rpc.call('get_state');
  rpc.receive({ type: 'response', id: 'unrelated', success: false });
  await rpc.reply('dlg', { cancelled: true });
  assert.deepEqual(written[2], { id: 'dlg', type: 'extension_ui_response', cancelled: true });
  rpc.receive({ type: 'response', id: written[1].id, success: true, data: { isStreaming: false } });
  rpc.receive({ type: 'response', id: written[0].id, success: true, data: { disposition: 'handled' } });
  assert.deepEqual(await first, { disposition: 'handled' });
  assert.deepEqual(await second, { isStreaming: false });
});

test('RPC fails closed on timeout and process loss', async () => {
  const rpc = new Rpc(async () => {});
  await assert.rejects(rpc.call('get_state', {}, 8), /не ответил/);
  const req = rpc.call('prompt');
  rpc.close();
  await assert.rejects(req, /закрыто/);
  await assert.rejects(rpc.call('prompt'), /не подключён/);
});

test('final blocks replace deltas; tool output stays with the correct invocation', () => {
  const t = new Transcript();
  t.delta({ type: 'thinking_delta', contentIndex: 0, delta: 'a' });
  t.delta({ type: 'text_delta', contentIndex: 1, delta: 'foo' });
  t.delta({ type: 'text_delta', contentIndex: 1, delta: 'bar' });
  assert.equal(t.streaming()[1].text, 'foobar');
  t.delta({ type: 'text_end', contentIndex: 1, content: 'result' });
  assert.equal(t.streaming()[1].text, 'result');
  t.message({
    role: 'assistant',
    content: [
      { type: 'text', text: 'final' },
      { type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'one' } },
      { type: 'toolCall', id: 'b', name: 'read' },
    ],
  });
  assert.equal(t.streaming().length, 0);
  t.tool({
    type: 'tool_execution_end',
    toolCallId: 'b',
    toolName: 'read',
    result: { role: 'toolResult', content: 'two' },
    durationMs: 42,
  });
  t.message({ role: 'toolResult', toolCallId: 'a', toolName: 'read', content: 'one' });
  t.message({ role: 'toolResult', toolCallId: 'b', toolName: 'read', content: 'updated' });
  assert.deepEqual(
    t.rows.map((r) => r.text),
    ['final', 'one', 'updated'],
  );
  assert.equal(t.rows[2].tool?.duration, 42);
});

test('one tool batch per assistant step, including out-of-order results and restored failures', () => {
  for (const historical of [false, true]) {
    const t = new Transcript();
    const call = (id: string, name = 'read') => ({ type: 'toolCall', id, name });
    t.message({ role: 'user', content: 'check' });
    t.message(
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'first' }, call('a'), call('b'), call('c', 'grep')],
      },
      historical,
    );
    for (const id of ['b', 'c', 'a'])
      t.message({
        role: 'toolResult',
        toolCallId: id,
        toolName: id === 'c' ? 'grep' : 'read',
        content: id,
        isError: id === 'b',
      });
    t.message({ role: 'assistant', content: [call('d')] }, historical);
    t.message({ role: 'assistant', content: [{ type: 'thinking', thinking: 'last' }] }, historical);
    t.message({ role: 'assistant', content: 'visible answer' });
    t.message({ role: 'user', content: 'next' });
    const items = timeline(t.rows, []);
    assert.deepEqual(
      items.map((item) => item.kind),
      ['message', 'activity', 'message', 'message'],
    );
    const work = items[1];
    assert.equal(work.kind, 'activity');
    assert.equal(work.latest?.row.text, 'last');
    assert.equal(work.failures, 1);
    assert.equal(work.lastBatch?.calls[0].tool?.id, 'd');
    const batches = work.steps.filter((step) => step.kind === 'batch');
    assert.deepEqual(
      batches.map((step) => batchLabel(step.calls)),
      ['read ×2 · grep', 'read'],
    );
    assert.deepEqual(
      batches[0].calls.map((row) => row.text),
      ['a', 'b', 'c'],
    );
  }
});

test('assistant message boundaries beat interleaved text and recycled provider call IDs', () => {
  const t = new Transcript();
  const read = { type: 'toolCall', id: '0', name: 'read' };
  t.message({
    role: 'assistant',
    content: [read, { type: 'text', text: 'still visible' }, { ...read, id: '1' }],
  });
  t.message({ role: 'toolResult', toolCallId: '0', content: 'first' });
  t.message({ role: 'toolResult', toolCallId: '1', content: 'error', isError: true });
  t.message({ role: 'assistant', content: [read] });
  t.message({ role: 'toolResult', toolCallId: '0', content: 'second' });
  const [first, text, second] = timeline(t.rows, []);
  assert.equal(first.kind, 'activity');
  assert.equal(first.failures, 1);
  assert.equal(batchLabel(first.lastBatch!.calls), 'read ×2');
  assert.equal(first.lastBatch?.calls[0].text, 'first');
  assert.equal(text.kind, 'message');
  assert.equal(text.row.text, 'still visible');
  assert.equal(second.kind, 'activity');
  assert.equal(second.lastBatch?.calls[0].text, 'second');
});

test('streamed calls form a single new batch, replaced in place on message_end', () => {
  const t = new Transcript();
  t.message({ role: 'assistant', content: [{ type: 'toolCall', id: 'a', name: 'read' }] });
  t.delta({ type: 'thinking_delta', contentIndex: 0, delta: 'more' });
  for (const contentIndex of [1, 2]) t.delta({ type: 'toolcall_start', contentIndex, toolName: 'read' });
  const live = timeline(t.rows, t.streaming())[0];
  assert.equal(live.kind, 'activity');
  assert.equal(live.latest?.live, true);
  assert.equal(live.lastBatch?.calls.length, 2);
  t.message({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'more' },
      { type: 'toolCall', id: 'b', name: 'read' },
      { type: 'toolCall', id: 'c', name: 'read' },
    ],
  });
  const final = timeline(t.rows, t.streaming())[0];
  assert.equal(final.kind, 'activity');
  assert.equal(final.key, live.key);
  assert.equal(final.lastBatch?.key, live.lastBatch?.key);
  assert.equal(final.latest?.live, false);
  assert.equal(final.steps.length, 3);
});

test('expanded Pi skills become a label plus the original prompt in live and restored chats', () => {
  const block = '<skill name="review" location="C:\\My skills\\SKILL.md">\nprivate\n\ninstructions\n</skill>';
  const text = 'Проверь\nвот это\n\nФайл: "demo.txt"\n```\ntext\n```';
  const t = new Transcript();
  t.message({ role: 'user', content: block });
  assert.deepEqual(t.rows[0], { kind: 'user', skill: 'review', text: '' });
  assert.equal(promptText(t.rows[0]), '/skill:review');
  t.message(
    {
      role: 'user',
      content: [
        { type: 'text', text: `${block}\n\n${text}` },
        { type: 'image', mimeType: 'image/png', data: 'abc' },
      ],
    },
    true,
  );
  assert.deepEqual(t.rows[1], { kind: 'user', skill: 'review', text, images: ['data:image/png;base64,abc'] });
  assert.equal(promptText(t.rows[1]), `/skill:review ${text}`);
  t.message({ role: 'user', content: `${block}\n\nHello`.replaceAll('\n', '\r\n') });
  assert.equal(t.rows[2].text, 'Hello');
  for (const content of [block.slice(0, -3), `Example: ${block}`, `${block} trailing`, '/skill:unknown']) {
    t.message({ role: 'user', content });
    assert.deepEqual(t.rows.at(-1), { kind: 'user', text: content });
  }
  t.message({ role: 'assistant', content: block });
  assert.deepEqual(t.rows.at(-1), { kind: 'assistant', text: block });
});

test('live and final usage stay separate from thinking and answer rows', () => {
  const t = new Transcript();
  const usage = { input: 20, output: 4, reasoning: 2, cacheRead: 10, cacheWrite: 0, totalTokens: 34 };
  t.delta({ type: 'thinking_delta', contentIndex: 0, delta: 'one' }, usage);
  t.delta({ type: 'thinking_delta', contentIndex: 0, delta: ' two' }, usage);
  assert.equal(t.streaming()[0].text, 'one two');
  assert.equal(t.streaming().length, 1);
  assert.deepEqual(t.usage, { ...usage, live: true });
  t.message({
    role: 'assistant',
    usage,
    content: [
      { type: 'thinking', thinking: 'done' },
      { type: 'thinking', redacted: true, thinking: 'hidden' },
      { type: 'text', text: 'answer' },
    ],
  });
  assert.deepEqual(t.streaming(), []);
  assert.deepEqual(
    t.rows.map((r) => r.kind),
    ['thinking', 'assistant'],
  );
  assert.deepEqual(t.usage, { ...usage, live: false });
  t.message({ role: 'user', content: 'next' });
  assert.equal(t.usage, undefined);
  t.message({ role: 'assistant', usage, content: 'restored' }, true);
  assert.deepEqual(t.usage, { ...usage, live: false });
});

test('MCP program and argv keep Windows paths and quoted arguments separate', () => {
  assert.deepEqual(localServer(String.raw`"C:\Tools Folder\mcp.exe" --path 'C:\my project' --flag`), {
    command: 'C:\\Tools Folder\\mcp.exe',
    args: ['--path', 'C:\\my project', '--flag'],
  });
  assert.deepEqual(localServer('npx -y @playwright/mcp@latest'), {
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
  });
  assert.throws(() => localServer('cmd\nmore'));
  assert.throws(() => localServer('tool "incomplete'));
});

test('MCP JSON snippets offer separate choices and accept a single entry', () => {
  const a = { command: 'test', args: ['--mcp'] };
  const b = { url: 'https://demo.invalid/mcp' };
  for (const json of [{ mcpServers: { a, b } }, { servers: { a, b } }, { a, b }]) {
    assert.deepEqual(jsonServers(JSON.stringify(json)), [
      { name: 'a', config: a },
      { name: 'b', config: b },
    ]);
  }
  assert.deepEqual(jsonServers(JSON.stringify(a)), [{ name: '', config: a }]);
  for (const invalid of ['null', '[]', '{', '{"mcpServers":{}}']) assert.throws(() => jsonServers(invalid));
});

test('markdown cannot inject HTML, navigate, or fetch remote images', () => {
  const html = markdown(
    '<img src=x onerror=alert()> ![a](https://example.com/image) [link](https://example.com) **ok**',
  );
  assert.doesNotMatch(html, /<img|<a[ >]|<script/i);
  assert.match(html, /<strong>ok<\/strong>/);
  assert.match(html, /role="link".*data-url="https:\/\/example.com\/"/);
});

test('only web links are actionable, including bare URLs outside code', () => {
  const html = markdown(
    'https://example.org/a?x=1&y=2. `https://code.org` [local](file:///x) [run](javascript:alert(1)) [other](app:foo) [relative](./foo)',
  );
  assert.equal(html.match(/<button/g)?.length, 1);
  assert.match(html, /data-url="https:\/\/example.org\/a\?x=1&amp;y=2"/);
});

test('streamed blocks preserve lists, references and unfinished fences', () => {
  const text = '# Title\n\n- [one][id]\n- two\n\n[id]: https://example.org\n\n```ts\nlet x';
  const blocks = markdownBlocks(text);
  assert.equal(blocks.length, 3);
  assert.equal(blocks.join(''), markdown(text));
  assert.deepEqual(markdownBlocks(text + ' = 1;\n```').slice(0, 2), blocks.slice(0, 2));
});
