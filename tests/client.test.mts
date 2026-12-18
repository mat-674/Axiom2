import test from 'node:test';
import assert from 'node:assert/strict';
import { Rpc, type Wire } from '../src/lib/rpc.ts';
import { Transcript } from '../src/lib/messages.ts';
import { markdown } from '../src/lib/markdown.ts';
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

test('live thinking and cumulative token snapshots are replaced once by the final message', () => {
  const t = new Transcript();
  const usage = { input: 20, output: 4, reasoning: 2, cacheRead: 10, cacheWrite: 0, totalTokens: 34 };
  t.delta({ type: 'thinking_delta', contentIndex: 0, delta: 'one' }, usage);
  t.delta({ type: 'thinking_delta', contentIndex: 0, delta: ' two' }, usage);
  assert.equal(t.streaming()[0].text, 'one two');
  assert.deepEqual(t.streaming()[1].usage, usage);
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
    ['thinking', 'assistant', 'usage'],
  );
  assert.equal(t.rows[2].usage?.totalTokens, 34);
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
});
