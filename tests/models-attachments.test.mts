import test from 'node:test';
import assert from 'node:assert/strict';
import { newModel, modelSource, levelEnabled, levelName, setLevel } from '../src/lib/models.ts';
import { thinkingLevels } from '../src/lib/types.ts';
import { attach, promptContent, splitFiles } from '../src/lib/attachments.ts';
import { Transcript } from '../src/lib/messages.ts';

test('exact catalog IDs inherit only first-party model metadata, not routing or credentials', () => {
  const id = 'gpt-6.3-astra';
  const model = newModel(id, 'openai-completions');
  assert.equal(modelSource(id), 'openai');
  assert.equal(model.contextWindow, 272000);
  assert.equal(model.maxTokens, 128000);
  assert.equal(model.cost?.input, 8);
  assert.deepEqual(model.input, ['text', 'image']);
  assert.ok(model.reasoning);
  assert.deepEqual(
    thinkingLevels.filter((level) => levelEnabled(model, level)),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
  for (const key of ['provider', 'api', 'baseUrl', 'headers', 'apiKey', 'compat']) assert.ok(!(key in model));
  assert.equal(newModel('claude-fable-5', 'anthropic-messages').compat?.forceAdaptiveThinking, true);
  assert.equal(newModel('claude-fable-5', 'openai-completions').compat, undefined);
  setLevel(model, 'high', 'deep');
  model.input.pop();
  assert.deepEqual(newModel(id, 'openai-responses').input, ['text', 'image']);
  assert.equal(newModel(id, 'openai-responses').thinkingLevelMap?.high, 'high');
  assert.equal(modelSource(id + '-unknown'), undefined);
  assert.equal(modelSource('__proto__'), undefined);
});

test('custom effort values use the Pi slots, null disables and missing means default', () => {
  const model = newModel('local', 'openai-responses');
  assert.equal(model.reasoning, false);
  assert.equal(model.contextWindow, 128000);
  assert.equal(levelEnabled(model, 'max'), false);
  setLevel(model, 'max', 'Ultra');
  assert.equal(levelName(model, 'max'), 'Ultra');
  assert.equal(levelEnabled(model, 'max'), true);
  setLevel(model, 'off', null);
  assert.equal(levelEnabled(model, 'off'), false);
  setLevel(model, 'off', '');
  assert.equal(levelEnabled(model, 'off'), true);
  assert.deepEqual(model.thinkingLevelMap, { max: 'Ultra' });
});

const png = new File([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)], 'pic.png');
test('prompt transports images natively and quotes UTF-8 files, including markdown fences', async () => {
  const files = await attach([], [new File(['```\nтест'], 'readme.md'), png], true);
  const prompt = promptContent('Explain', files, true);
  assert.equal(prompt.message, 'Explain\n\nФайл: "readme.md"\n````\n```\nтест\n````');
  const image = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
  assert.deepEqual(prompt.images, [image]);
  assert.deepEqual(splitFiles(prompt.message), {
    text: 'Explain',
    files: [{ name: 'readme.md', text: '```\nтест' }],
  });
  assert.equal(splitFiles('normal\n```\ntext\n```').files.length, 0);
  const pair = await attach([], [new File(['one'], 'a.txt'), new File(['two'], 'b.txt')], false);
  assert.deepEqual(splitFiles(promptContent('Review', pair, false).message), {
    text: 'Review',
    files: [
      { name: 'a.txt', text: 'one' },
      { name: 'b.txt', text: 'two' },
    ],
  });
  const history = new Transcript();
  history.message({ role: 'user', content: [{ type: 'text', text: prompt.message }, image] }, true);
  assert.deepEqual(history.rows[0].images, ['data:image/png;base64,iVBORw0KGgo=']);
  assert.throws(() => promptContent('', files, false), /изображений/);
  assert.ok(promptContent('', [files[1]], true).message.includes('pic.png'));
  assert.deepEqual(promptContent('plain', [], false), { message: 'plain' });
});

test('unsupported models, binary data and size limits fail before submission', async () => {
  await assert.rejects(attach([], [png], false), /изображений/);
  await assert.rejects(attach([], [new File(['%PDF-1.6'], 'a.pdf')], true), /UTF-8/);
  await assert.rejects(attach([], [new File([Uint8Array.of(255, 0)], 'a.txt')], true), /UTF-8/);
  await assert.rejects(attach([], [new File(['a'.repeat(262145)], 'large')], true), /256/);
  await assert.rejects(attach([], Array(11).fill(png), true), /10 файлов/);
});
