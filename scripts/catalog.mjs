// Refresh the offline catalog with the same Pi release as scripts/runtime.mjs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const version = '1.10.0';
const sha512 = 'hLqgzg3X5kNHgNAHo38LX/er0U3nDpsoO/bWRpGu79LcHzXv95oN1kuGx3xJBBIOu4TdEWhbZ0os2Bz7DEon8g==';
// Only first-party chat models. Do not let a gateway, reseller or subscription
// shadow the original model (e.g. openai-codex has different effort mappings).
const providers = [
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'xai',
  'moonshotai',
  'kimi-coding',
  'zai',
  'minimax',
  'xiaomi',
  'meta',
  'ant-ling',
  'qwen-token-plan',
  'mistral',
];
const response = await fetch(`https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-${version}.tgz`);
if (!response.ok) throw Error(`pi-ai: HTTP ${response.status}`);
const archive = Buffer.from(await response.arrayBuffer());
if (createHash('sha512').update(archive).digest('base64') !== sha512) throw Error('Invalid pi-ai SHA-512');
const dir = mkdtempSync(join(tmpdir(), 'axiom-catalog-'));
try {
  writeFileSync(join(dir, 'pi.tgz'), archive);
  execFileSync('tar', ['-xzf', 'pi.tgz', 'package/dist/providers/data'], { cwd: dir });
  const models = new Map();
  for (const provider of providers) {
    const data = JSON.parse(
      readFileSync(join(dir, 'package/dist/providers/data', provider + '.json'), 'utf8'),
    );
    for (const model of Object.values(data).flatMap(Object.values)) {
      if (model.type !== 'chat' || model.provider !== provider) continue;
      const {
        id,
        name,
        api,
        contextWindow,
        maxTokens,
        input,
        reasoning,
        thinkingLevelMap,
        cost,
        inputLimits,
        promptCache,
      } = model;
      if (provider === 'qwen-token-plan' && !id.startsWith('qwen')) continue;
      if (provider === 'mistral' && /^(deepseek|zai)-/.test(id)) continue;
      if (models.has(id)) throw Error(`Ambiguous ID: ${id}`);
      // Only reasoning-related protocol options, never endpoints, headers, fallback routes or tool flags.
      const compat = Object.fromEntries(
        [
          'forceAdaptiveThinking',
          'thinkingFormat',
          'supportsReasoningEffort',
          'requiresReasoningContentOnAssistantMessages',
          'thinkingTokenBudgetField',
        ]
          .filter((key) => model.compat?.[key] !== undefined)
          .map((key) => [key, model.compat[key]]),
      );
      models.set(id, {
        provider,
        api,
        id,
        name,
        contextWindow,
        maxTokens,
        input,
        reasoning,
        thinkingLevelMap,
        cost,
        inputLimits,
        promptCache,
        compat: Object.keys(compat).length ? compat : undefined,
      });
    }
  }
  const rows = [...models.values()].map((m) => JSON.stringify(m));
  writeFileSync(new URL('../src/lib/catalog.generated.json', import.meta.url), `[\n${rows.join(',\n')}\n]\n`);
  console.log(`pi-ai ${version}: ${rows.length} models`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
