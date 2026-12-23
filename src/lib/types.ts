// Keep a full SemVer for package metadata and update comparisons.
export const displayVersion = (version: string) => version.replace(/^(\d+\.\d+)\.0$/, '$1');

export const apis = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Google Gemini',
};
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof thinkingLevels)[number];
export type Model = {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  input: string[];
  cost?: Record<string, unknown>;
  inputLimits?: Record<string, unknown>;
  promptCache?: Record<string, unknown>;
  compat?: Record<string, unknown>;
};
export type LiveModel = Model & { provider: string; api: string };
// The live composer only needs the selected model, not the provider editor's catalog.
export function levelName(model: Model | undefined, level: string) {
  return model?.thinkingLevelMap?.[level as ThinkingLevel] || level;
}
export type Provider = {
  id?: string;
  name: string;
  baseUrl: string;
  api: keyof typeof apis;
  hasKey: boolean;
  models: Model[];
};
export type Session = { file: string; title: string; modified: number; revision: string };
export type Command = {
  name: string;
  description?: string;
  source: string;
  sourceInfo?: { source: string; origin: string; scope: string };
};
export type Runtime = 'system' | 'bundled';
export type Profile = 'axiom' | 'shared';
export type Runtimes = {
  android?: boolean;
  client?: boolean;
  starting?: boolean;
  stopping?: boolean;
  status?: string;
  image?: 'absent' | 'partial' | 'installed';
  diskBytes?: number;
  done?: number;
  total?: number;
  system: boolean;
  bundled: boolean;
  version?: string;
  rollback?: string;
  axiom?: string;
  shared?: string;
};
export type Dialog = {
  id: string;
  method: 'input' | 'editor' | 'select' | 'confirm';
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
};
export type State = {
  sessionFile?: string;
  sessionName?: string;
  model?: LiveModel;
  thinkingLevel?: string;
  isStreaming: boolean;
  isCompacting: boolean;
};
export type TokenCounts = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};
export type Usage = TokenCounts & {
  reasoning?: number;
  totalTokens: number;
  cost?: { total: number };
};
export type Stats = {
  cost?: number;
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  tokens?: TokenCounts & { total: number };
};
export const basename = (path: string) => path.split(/[/\\]/).filter(Boolean).at(-1) || path;
export function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
