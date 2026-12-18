import catalog from './catalog.generated.json' with { type: 'json' };
import type { Model, Provider, ThinkingLevel } from './types.ts';

const models = new Map<string, Model & { provider: string; api: string }>(catalog.map((m) => [m.id, m]));

export function modelSource(id: string) {
  return models.get(id)?.provider;
}

export function newModel(id: string, api: Provider['api']): Model {
  const known = models.get(id);
  if (!known)
    return { id, name: id, contextWindow: 128000, maxTokens: 16384, input: ['text'], reasoning: false };
  const { provider, api: protocol, compat, ...model } = structuredClone(known);
  return protocol === api && compat ? { ...model, compat } : model;
}

export function levelEnabled(model: Model, level: ThinkingLevel) {
  const value = model.thinkingLevelMap?.[level];
  return value === undefined ? level !== 'xhigh' && level !== 'max' : value !== null;
}

export function setLevel(model: Model, level: ThinkingLevel, value: string | null) {
  model.thinkingLevelMap ??= {};
  const map = model.thinkingLevelMap;
  if (value === '') {
    if (level === 'xhigh' || level === 'max') map[level] = level;
    else delete map[level];
  } else map[level] = value;
}

export function levelName(model: Model | undefined, level: string) {
  return model?.thinkingLevelMap?.[level as ThinkingLevel] || level;
}
