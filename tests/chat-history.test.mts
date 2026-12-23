import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { editedContent, splitFiles } from '../src/lib/attachments.ts';
import { Transcript } from '../src/lib/messages.ts';
import { wireRow } from '../src/lib/device-protocol.ts';

const exe = resolve('src-tauri/runtime/pi/pi.exe');

test('editing keeps the original images, files and skill on the host', () => {
  const t = new Transcript();
  const text = '<skill name="help" location="a">\nprivate\n</skill>\n\nold\n\nФайл: "a.md"\n```\nsecret\n```';
  t.message({
    role: 'user',
    timestamp: 14,
    content: [
      { type: 'text', text },
      { type: 'image', data: 'abc', mimeType: 'image/png' },
    ],
  });
  const row = t.rows[0];
  const peer = wireRow(row);
  assert.equal(peer.timestamp, 14);
  assert.equal(peer.attached, true);
  assert.doesNotMatch(JSON.stringify(peer), /secret|private|abc/);
  assert.equal(wireRow(row, 2).timestamp, undefined);
  const result = editedContent(row, 'new', true);
  assert.equal(splitFiles(result.message).text, '/skill:help new');
  assert.equal(splitFiles(result.message).files[0].text, 'secret');
  assert.equal(result.images[0].data, 'abc');
  assert.throws(() => editedContent(row, 'new', false));
  t.message({
    role: 'assistant',
    content: [{ type: 'text', text: 'failed partial' }],
    timestamp: 24,
    stopReason: 'error',
  });
  assert.equal(t.rows.length, 2);
  assert.equal(t.rows[1].timestamp, 24);
  assert.equal(t.rows[1].kind, 'error');
});

test(
  'Pi RPC: retry reuses exact provider messages including a tool result; edits persist on the active branch',
  { skip: !existsSync(exe), timeout: 60000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'axiom-test-'));
    const file = join(dir, 'history.jsonl');
    const seen = [];
    let retries = 0;
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      seen.push(JSON.parse(Buffer.concat(chunks).toString()).messages);
      const temporary = seen.length === 8 || seen.length === 9;
      if (temporary || [1, 3, 4].includes(seen.length)) {
        res.writeHead(temporary ? 503 : 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'FAILURE_SENTINEL' } }));
        return;
      }
      const tool = seen.length === 2;
      const delta = tool
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'read', arguments: '{"path":"fixture.txt"}' },
              },
            ],
          }
        : { role: 'assistant', content: 'OK' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [part, finish_reason] of [
        [delta, null],
        [{}, tool ? 'tool_calls' : 'stop'],
      ])
        res.write(
          `data: ${JSON.stringify({ id: 'check', object: 'chat.completion.chunk', model: 'fixture', choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`,
        );
      res.end('data: [DONE]\n\n');
    }).listen(0, '127.0.0.1');
    let child,
      lines,
      stderr = '';
    t.after(() => {
      child?.kill();
      server.close();
      server.closeAllConnections();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    await once(server, 'listening');
    writeFileSync(join(dir, 'fixture.txt'), 'TOOL_RESULT');
    writeFileSync(
      join(dir, 'models.json'),
      JSON.stringify({
        providers: {
          fixture: {
            apiKey: 'dummy',
            api: 'openai-completions',
            baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
            models: [
              {
                id: 'fixture',
                name: 'test',
                contextWindow: 128000,
                maxTokens: 4000,
                input: ['text'],
                reasoning: false,
              },
            ],
          },
        },
      }),
    );
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir, NO_PROXY: '127.0.0.1', PI_OFFLINE: '1' };
    for (const key of Object.keys(env))
      if (
        /^(PI_SESSION|PI_PROVIDER|PI_MODEL|PI_CODING_AGENT_SESSION_DIR|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)/i.test(
          key,
        )
      )
        delete env[key];
    function start() {
      child = spawn(
        exe,
        [
          '--mode',
          'rpc',
          '--offline',
          '--no-extensions',
          '--tools',
          'read',
          '--no-skills',
          '--no-context-files',
          '--no-mcp',
          '--extension',
          resolve('pi/axiom-chat.js'),
          '--session',
          file,
          '--model',
          'fixture/fixture',
        ],
        { cwd: dir, env, windowsHide: true },
      );
      child.stderr.on('data', (data) => (stderr += data));
      lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    }
    async function rpc(message?: string) {
      child.stdin.write(
        JSON.stringify(message ? { type: 'prompt', message, id: 'go' } : { type: 'get_messages', id: 'go' }) +
          '\n',
      );
      let ack,
        settled = !message || /^\/axiom-history-v1 (edit|restore) /.test(message),
        confirmed = !message?.startsWith('/axiom-history-v1');
      while (!ack || !settled || !confirmed) {
        const line = await lines.next();
        assert.ok(!line.done, stderr);
        const e = JSON.parse(line.value);
        if (e.type === 'extension_error') assert.fail(e.error);
        if (e.type === 'extension_ui_request' && e.statusKey === 'axiom-history-v1') confirmed = true;
        if (e.type === 'auto_retry_start') retries++;
        if (e.type === 'agent_settled') settled = true;
        if (e.type === 'response') {
          assert.ok(e.success, e.error);
          ack = e.data;
        }
      }
      return ack.messages;
    }
    async function restart() {
      child.stdin.end();
      await once(child, 'close');
      start();
      return rpc();
    }
    async function retry(history) {
      const failure = history.findLast((m) => m.role === 'assistant');
      assert.equal(failure.stopReason, 'error', stderr + JSON.stringify(failure));
      await rpc(`/axiom-history-v1 retry ${failure.timestamp}`);
    }
    start();
    await rpc('ORIGINAL_USER');
    await retry(await rpc());
    assert.deepEqual(seen[1], seen[0]);
    assert.match(JSON.stringify(seen[2]), /TOOL_RESULT/);
    await retry(await restart());
    await retry(await rpc());
    assert.equal(seen.length, 5);
    assert.deepEqual(seen[3], seen[2]);
    assert.deepEqual(seen[4], seen[2]);
    await rpc('OBSOLETE');
    const history = await rpc();
    assert.ok(!history.some((m) => m.stopReason === 'error' || m.customType === 'axiom-retry-v1'));
    const user = history.find((m) => m.role === 'user');
    await rpc(`/axiom-history-v1 edit ${user.timestamp}`);
    assert.ok(!(await rpc()).some((m) => m.role === 'user'));
    await rpc(`/axiom-history-v1 restore ${user.timestamp}`);
    assert.deepEqual(await rpc(), history);
    await rpc(`/axiom-history-v1 edit ${user.timestamp}`);
    await rpc('REPLACEMENT');
    const active = await restart();
    for (const list of [active, seen.at(-1)]) {
      assert.equal(list.filter((m) => m.role === 'user').length, 1);
      assert.match(JSON.stringify(list), /REPLACEMENT/);
      assert.doesNotMatch(
        JSON.stringify(list),
        /ORIGINAL_USER|FAILURE_SENTINEL|TOOL_RESULT|OBSOLETE|axiom-history|продолжить/i,
      );
    }
    assert.ok(readFileSync(file, 'utf8').includes('ORIGINAL_USER'), 'raw tree retains old branch');
    // Let Pi exhaust its automatic retry before testing the manual action.
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({ retry: { enabled: true, baseDelayMs: 30, maxRetries: 1 } }),
    );
    await restart();
    await rpc('TRANSIENT');
    assert.equal(retries, 1);
    assert.equal(seen.length, 9);
    await retry(await rpc());
    assert.equal(seen.length, 10);
    assert.deepEqual(seen[7], seen[8]);
    assert.deepEqual(seen[8], seen[9]);
  },
);
