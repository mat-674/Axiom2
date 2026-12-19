import assert from 'node:assert/strict';
import test from 'node:test';
import { TerminalInput } from '../src/lib/terminal-input.ts';

const guard = '\x1b[16;42;0;0;0;1_'.repeat(2);
const esc = '\x1b[27;1;27;1;0;1_\x1b[27;1;27;0;0;1_';
const paste = '\x1b[200~первая\rвторая\x1b[201~';

function fixture() {
  const events: string[] = [];
  const input = new TerminalInput();
  const sink = {
    async write(data: string) {
      events.push(data);
    },
    async resize(cols: number, rows: number) {
      events.push(`${cols}x${rows}`);
    },
  };
  return { input, events, sink };
}

test('ordinary shells and unnegotiated ConPTY sessions only receive original xterm data', async () => {
  const { input, events, sink } = fixture();
  input.resize(100, 25);
  input.push('\x1b');
  input.push(paste);
  await input.flush(sink);
  assert.deepEqual(events, ['100x25', '\x1b' + paste]);
});

test('Git Bash: coalesce resizes and guard only the first input after a completed resize', async () => {
  const { input, events, sink } = fixture();
  input.gitBashWin32 = true;
  input.push('a');
  await input.flush(sink);
  input.resize(90, 12);
  const resizing = input.flush(sink);
  input.resize(100, 20);
  input.resize(120, 40);
  await resizing;
  assert.deepEqual(events, ['a', '90x12', '120x40']);
  input.push(paste);
  const sending = input.flush(sink);
  input.push('\r');
  await Promise.all([sending, input.flush(sink)]);
  input.push('b');
  await input.flush(sink);
  assert.equal(events.slice(3).join(''), guard + paste + '\rb');
});

test('Git Bash: Esc and Alt stay distinct from CSI, SS3, Ctrl+C and literal paste contents', async () => {
  const { input, events, sink } = fixture();
  input.gitBashWin32 = true;
  input.resize(80, 24);
  for (const key of ['\x1b', '\x1b[', '\x1b\x1b', '\x1b[A', '\x1bOP', '\x03', paste]) input.push(key);
  await input.flush(sink);
  assert.deepEqual(events, ['80x24', guard + esc + esc + '[' + esc + esc + '\x1b[A\x1bOP\x03' + paste]);
});

test('resizing during a large paste cannot split the paste with a guard or a UTF-16 pair', async () => {
  const { input, events, sink } = fixture();
  input.gitBashWin32 = true;
  const text = '\x1b[200~' + 'x'.repeat(16377) + '🌄'.repeat(24000) + '\x1b[201~';
  assert.ok(input.push(text));
  const first = input.flush(sink);
  input.resize(80, 30);
  input.push('c');
  await first;
  const index = events.indexOf('80x30');
  assert.ok(index > 1);
  const chunks = events.slice(0, index);
  assert.ok(chunks.every((s) => s.length <= 16384 && s.isWellFormed()));
  assert.equal(chunks.join(''), text);
  assert.deepEqual(events.slice(index + 1), [guard + 'c']);
});

test('reject oversized input and cancel pending input when a tab closes during resize', async () => {
  const { input, events, sink } = fixture();
  input.gitBashWin32 = true;
  assert.equal(input.push('x'.repeat(2 * 1024 * 1024 + 1)), false);
  input.resize(90, 30);
  const resizing = input.flush(sink);
  input.push(paste);
  input.close();
  await resizing;
  assert.deepEqual(events, ['90x30']);
});
