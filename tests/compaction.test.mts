import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import compaction from '../pi/axiom-compaction.js';

function setup(complete, retry = {}) {
  const handlers = {},
    notifications = [],
    requests = [];
  compaction({ on: (name, fn) => (handlers[name] = fn), getSettings: () => ({ retry }) });
  const abort = new AbortController();
  const event = {
    signal: abort.signal,
    customInstructions: 'Focus on tests',
    preparation: {
      tokensBefore: 256531,
      firstKeptEntryId: 'original-cut',
      previousSummary: 'goal ' + '🎉'.repeat(70000) + ' latest',
      messagesToSummarize: [
        { role: 'user', content: 'Keep my changes' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'excluded-thinking' },
            { type: 'toolCall', name: 'edit', arguments: { path: 'example.ts', edits: ['excluded-body'] } },
          ],
        },
        { role: 'bashExecution', excludeFromContext: true, command: 'excluded-shell', output: 'excluded' },
        { role: 'toolResult', toolName: 'read', content: [{ type: 'image', data: 'excluded-image' }] },
      ],
      turnPrefixMessages: [
        { role: 'user', content: [{ type: 'text', text: 'Now test' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Checking' }] },
        {
          role: 'toolResult',
          toolName: 'bash',
          isError: true,
          content: [{ type: 'text', text: 'build failed' }],
        },
      ],
    },
  };
  const ctx = {
    model: { contextWindow: 272000, maxTokens: 128000 },
    modelRegistry: {
      streamSimple(model, context, options) {
        requests.push({ model, context, options });
        return { result: complete };
      },
    },
    hasUI: true,
    ui: { notify: (text) => notifications.push(text), setStatus: (_, value) => notifications.push(value) },
  };
  const run = async () => {
    const result = await handlers.session_before_compact(event, ctx);
    if (result?.compaction) handlers.session_compact({ compactionEntry: result.compaction }, ctx);
    return result;
  };
  return { abort, event, ctx, notifications, requests, run };
}

const success = {
  stopReason: 'stop',
  content: [{ type: 'text', text: 'Replacement' }],
  usage: { totalTokens: 123 },
};

test('rewrite uses both projected spans and keeps Pi cut, current model, cost and focus', async () => {
  const { run, ctx, notifications, requests } = setup(() => success);
  const { compaction: result } = await run();
  assert.equal(result.firstKeptEntryId, 'original-cut');
  assert.equal(result.tokensBefore, 256531);
  assert.equal(result.summary, 'Replacement');
  assert.deepEqual(result.usage, success.usage);
  assert.deepEqual(notifications, []);
  assert.equal(requests.length, 1);
  const { model, context, options } = requests[0];
  assert.equal(model, ctx.model);
  assert.equal(options.maxTokens, 6000);
  assert.equal(options.cacheRetention, 'none');
  const input = context.messages[0].content;
  assert.ok(input.isWellFormed() && input.length < 121000);
  for (const part of [
    'goal',
    'latest',
    'Focus on tests',
    'Keep my changes',
    'Now test',
    'example.ts',
    'build failed',
  ])
    assert.ok(input.includes(part));
  assert.doesNotMatch(input, /excluded/);
});

test('invalid completions and non-retryable failures produce bounded local notes, not partial output', async () => {
  for (const response of [
    { ...success, stopReason: 'length' },
    { ...success, stopReason: 'error', errorMessage: '401' },
    { ...success, content: [] },
    { ...success, content: [...success.content, { type: 'toolCall' }] },
    { ...success, content: [{ type: 'text', text: 'Replacement'.repeat(3000) }] },
  ]) {
    const { run, requests, notifications } = setup(() => response);
    const { compaction: c } = await run();
    assert.equal(requests.length, 1);
    assert.equal(c.firstKeptEntryId, 'original-cut');
    assert.match(c.summary, /goal[\s\S]*latest[\s\S]*Now test[\s\S]*Checking[\s\S]*example.ts/);
    assert.doesNotMatch(c.summary, /Replacement|excluded|build failed/);
    assert.ok(c.summary.length < 12500 && c.summary.isWellFormed());
    assert.match(notifications.at(-1), /локально/);
  }
});

test('a hung provider that ignores abort cannot hold compaction past the wall clock limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, requests, notifications } = setup(() => new Promise(() => {}));
  const result = run();
  await Promise.resolve();
  t.mock.timers.tick(120000);
  assert.equal((await result).compaction.details.axiomCompaction, 'timeout');
  assert.equal(requests[0].options.signal.aborted, true);
  assert.match(notifications.at(-1), /120 с/);
});

test('a transient disconnect gets one retry, unless disabled', async () => {
  for (const enabled of [true, false]) {
    let n = 0;
    const { run, requests, notifications } = setup(
      () => {
        if (++n === 1) throw Error('408 stream disconnected');
        return success;
      },
      { enabled },
    );
    const c = (await run()).compaction;
    assert.equal(requests.length, enabled ? 2 : 1);
    assert.equal(c.details.axiomCompaction, enabled ? 'model' : 'provider');
    if (enabled) assert.match(notifications[0], /Повтор/);
  }
});

test('Stop is cancellation, including during retry, never a fallback', async () => {
  for (const retry of [false, true]) {
    const { abort, run, notifications, requests } = setup(() => {
      if (retry) throw Error('408');
      return new Promise(() => {});
    });
    const result = run();
    await new Promise((resolve) => setImmediate(resolve));
    abort.abort();
    assert.deepEqual(await result, { cancel: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.signal.aborted, true);
    assert.doesNotMatch(notifications.join(' '), /локально/);
  }
});

const exe = resolve('src-tauri/runtime/pi/pi.exe');
test(
  'Pi RPC: threshold → failed summary → local checkpoint → real prompt; abort leaves no checkpoint',
  {
    skip: process.platform !== 'win32' || !existsSync(exe),
    timeout: 35000,
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'axiom-compact-'));
    const history = join(dir, 'history.jsonl');
    const model = 'local-test';
    const api = 'openai-completions';
    const provider = 'stub';
    const seen = [];
    let child,
      abort = false;
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      seen.push(body);
      if (abort) {
        child.stdin.write('{"type":"abort","id":"stop"}\n');
        return;
      }
      if (seen.length === 1) {
        res.writeHead(408, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'stream disconnected' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [delta, finish_reason] of [
        [{ role: 'assistant', content: 'OK' }, null],
        [{}, 'stop'],
      ]) {
        res.write(
          `data: ${JSON.stringify({ id: 'check', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      }
      res.end('data: [DONE]\n\n');
    });
    t.after(() => {
      child?.kill();
      server.close();
      server.closeAllConnections();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    writeFileSync(
      join(dir, 'models.json'),
      JSON.stringify({
        providers: {
          [provider]: {
            apiKey: 'dummy',
            api,
            baseUrl,
            models: [
              {
                id: model,
                name: model,
                contextWindow: 272000,
                maxTokens: 128000,
                input: ['text'],
                reasoning: false,
              },
            ],
          },
        },
      }),
    );
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    const timestamp = new Date(Date.now() - 60000).toISOString();
    const usage = {
      input: 256000,
      output: 531,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 256531,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const entries = [
      { type: 'session', id: 'test', version: 3, cwd: dir },
      { type: 'model_change', id: 'model', parentId: null, modelId: model, provider },
      {
        type: 'message',
        id: 'old',
        parentId: 'model',
        message: { role: 'user', content: 'ORIGINAL GOAL', timestamp: Date.parse(timestamp) },
      },
      {
        type: 'message',
        id: 'heavy',
        parentId: 'old',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'x'.repeat(130000) }],
          api,
          model,
          provider,
          usage,
          stopReason: 'stop',
          timestamp: Date.parse(timestamp),
        },
      },
      {
        type: 'message',
        id: 'recent',
        parentId: 'heavy',
        message: {
          role: 'user',
          content: 'KEEP VERBATIM' + 'z'.repeat(44000),
          timestamp: Date.parse(timestamp),
        },
      },
      {
        type: 'message',
        id: 'tail',
        parentId: 'recent',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'y'.repeat(44000) }],
          api,
          model,
          provider,
          usage,
          stopReason: 'stop',
          timestamp: Date.parse(timestamp),
        },
      },
    ];
    const prefix = entries.map((e) => JSON.stringify({ timestamp, ...e })).join('\n') + '\n';
    for (abort of [false, true]) {
      writeFileSync(history, prefix);
      const events = [];
      const env = { ...process.env, PI_CODING_AGENT_DIR: dir, NO_PROXY: '127.0.0.1', PI_OFFLINE: '1' };
      for (const key of Object.keys(env))
        if (
          /^(PI_SESSION|PI_PROVIDER|PI_MODEL|PI_CODING_AGENT_SESSION_DIR|AXIOM2_COMPACTION|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)/i.test(
            key,
          )
        )
          delete env[key];
      child = spawn(
        exe,
        [
          '--mode',
          'rpc',
          '--offline',
          '--no-extensions',
          '--no-tools',
          '--no-skills',
          '--no-context-files',
          '--no-mcp',
          '--extension',
          resolve('pi/axiom-compaction.js'),
          '--session',
          history,
        ],
        { cwd: dir, env, windowsHide: true },
      );
      let buffer = '',
        stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        const lines = (buffer + chunk).split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const e = JSON.parse(line);
          events.push(e);
          if (e.type === 'agent_settled' || (e.type === 'response' && !e.success)) child.stdin.end();
        }
      });
      child.stdin.write('{"type":"prompt","id":"go","message":"next request"}\n');
      assert.equal((await once(child, 'close'))[0], 0, stderr);
      const saved = readFileSync(history, 'utf8');
      assert.ok(saved.startsWith(prefix));
      const end = events.find((e) => e.type === 'compaction_end');
      assert.ok(end, stderr + JSON.stringify(events.map((e) => [e.type, e.error])));
      assert.equal(end.aborted, abort);
      assert.equal(events.filter((e) => e.type === 'extension_error').length, 0);
      assert.equal(events.filter((e) => e.type === 'agent_settled').length, 1);
      if (abort) {
        assert.equal(seen.length, 3);
        assert.ok(!saved.includes('"type":"compaction"'));
      } else {
        assert.equal(seen.length, 2);
        assert.equal(seen[0].max_completion_tokens ?? seen[0].max_tokens, 6000);
        assert.equal(end.result.details.axiomCompaction, 'provider');
        assert.equal(end.result.firstKeptEntryId, 'recent');
        assert.ok(end.result.estimatedTokensAfter < 35000);
        assert.match(
          JSON.stringify(seen[1].messages),
          /ORIGINAL GOAL[\s\S]*KEEP VERBATIM[\s\S]*next request/,
        );
        assert.ok(events.some((e) => e.message?.content?.[0]?.text === 'OK'));
      }
    }
  },
);
