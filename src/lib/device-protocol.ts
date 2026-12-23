// The wire protocol contains views, not Tauri invocations or arbitrary Pi RPC.
import type { Chat } from './chat.svelte.ts';
import type { Row } from './messages.ts';
import type { Dialog, LiveModel, Stats, TokenCounts, Usage } from './types.ts';
import { splitFiles } from './attachments.ts';
import { RejectedCommand } from './rpc.ts';

export type HistoryAction = { op: 'retry'; timestamp: number } | { op: 'edit'; timestamp: number; text: string };
export type Action =
  | HistoryAction
  | { op: 'prompt'; text: string; mode: 'steer' | 'followUp'; upload?: string }
  | { op: 'abort' }
  | { op: 'select'; model: string; provider: string }
  | { op: 'level'; level: string }
  | { op: 'answer'; question: string; fields: Record<string, unknown> };
export type Target = { project: string; chat?: string; file?: string };
export type Command = Target &
  (
    | Action
    | { op: 'open' | 'new' }
    | { op: 'folder'; path: string }
    | { op: 'attach'; upload: string; index: number; data: string }
  );
export type Directory = {
  id: string;
  name: string;
  chats: { id?: string; file?: string; title: string; indicator?: string }[];
}[];
export type View = Pick<
  Chat,
  | 'ready'
  | 'connecting'
  | 'running'
  | 'phase'
  | 'error'
  | 'queued'
  | 'dialogs'
  | 'level'
  | 'levels'
  | 'stats'
  | 'usage'
  | 'commands'
  | 'model'
  | 'models'
  | 'streaming'
  | 'rows'
> & { name: string; historyActions?: boolean };
export type Manifest = { catalog: string[]; history: string[][]; indexing?: boolean };
export type Packet =
  | {
      kind: 'watch';
      cursor: string;
      chat: string;
      seq: number;
      chunks?: boolean;
      compact?: boolean;
      get?: string;
      refresh?: boolean;
    }
  | { kind: 'chunk'; cursor: string; hash: string; data: string }
  | {
      kind: 'view';
      cursor: string;
      chat: string;
      seq: number;
      list: Directory;
      view?: View;
      error?: string;
      sync?: Manifest;
      reuseMenu?: boolean;
      limited?: boolean;
      folders?: 'windows' | 'android';
      attachments?: boolean;
    }
  | { kind: 'command'; id: string; command: Command }
  | { kind: 'ack'; id: string; error?: string; chat?: string; rejected?: boolean };

const short = (s: string, n = 200) => (s.length > n ? s.slice(0, n) + '…' : s);
// Filter the whole row BEFORE chunking: attachment fences can span blocks.
export function wireRow({ kind, text, skill, tool, images, timestamp }: Row, limit?: number): Row {
  const parts = kind === 'user' ? splitFiles(text) : undefined;
  const prompt = parts?.text ?? text;
  return {
    kind,
    ...(timestamp !== undefined && (limit === undefined || prompt.length <= limit || kind === 'error') ? { timestamp } : {}),
    ...(timestamp !== undefined && (images?.length || parts?.files.length) ? { attached: true } : {}),
    text:
      (limit === undefined ? prompt : short(prompt, limit)) +
      (images?.length || parts?.files.length ? '\n[Вложения на устройстве]' : ''),
    skill: skill && short(skill),
    tool: tool && {
      id: short(tool.id),
      batch: short(tool.batch),
      name: short(tool.name),
      duration: tool.duration,
      state: tool.state,
      args: {},
    },
  };
}
// Live deltas and legacy snapshots must still fit a single transport packet.
export function rowsForWire(rows: Row[], budget = 64000): Row[] {
  const out: Row[] = [];
  for (let i = rows.length - 1; i >= 0 && out.length < 180 && budget > 0; i--) {
    const row = wireRow(rows[i], Math.min(16000, budget));
    budget -= row.text.length;
    out.push(row);
  }
  if (out.length < rows.length)
    out.push({
      kind: 'note',
      text: 'Показана последняя часть чата. Полная история — на устройстве выполнения.',
    });
  return out.reverse();
}
function modelView(m: LiveModel): LiveModel {
  const { name, id, api, provider, contextWindow, maxTokens, input, reasoning, thinkingLevelMap } = m;
  return { name, id, api, provider, contextWindow, maxTokens, input, reasoning, thinkingLevelMap };
}
// Runtime RPC values have more fields than their TypeScript interfaces (for
// example sessionFile in get_session_stats, or extension-specific payloads).
function counts({ input, output, cacheRead, cacheWrite }: TokenCounts) {
  return { input, output, cacheRead, cacheWrite };
}
function statsView({ cost, tokens, contextUsage: v }: Stats): Stats {
  return {
    cost,
    tokens: tokens && { ...counts(tokens), total: tokens.total },
    contextUsage: v && { tokens: v.tokens, contextWindow: v.contextWindow, percent: v.percent },
  };
}
function usageView(v: Usage & { live: boolean }) {
  return {
    ...counts(v),
    totalTokens: v.totalTokens,
    reasoning: v.reasoning,
    cost: v.cost && { total: v.cost.total },
    live: v.live,
  };
}
function dialogView({ id, method, title, message, options, placeholder, prefill }: Dialog): Dialog {
  return { id, method, title, message, options, placeholder, prefill };
}
// Model catalogs and extension commands can outweigh a streaming update by
// orders of magnitude. Reuse only an acknowledged menu on the same watch.
export class WatchMenu {
  private models?: Chat['models'];
  private commands?: Chat['commands'];
  private provider?: string;
  private model?: string;
  private since = Infinity;
  private acknowledged = 0;
  ack(seq: number) {
    this.acknowledged = Math.max(this.acknowledged, seq);
  }
  reuse(c: Chat, next: number) {
    if (this.models === c.models && this.commands === c.commands && this.provider === c.model?.provider && this.model === c.model?.id)
      return this.acknowledged >= this.since;
    this.models = c.models;
    this.commands = c.commands;
    this.provider = c.model?.provider;
    this.model = c.model?.id;
    this.since = next;
    return false;
  }
}

export function chatView(c: Chat, control: boolean, chunked = false, reuseMenu = false): View {
  return {
    ready: c.ready,
    historyActions: control && c.historyActions,
    connecting: c.connecting,
    running: c.running,
    phase: c.phase,
    error: short(c.error, 1200),
    queued: c.queued.slice(0, 20).map((s) => short(splitFiles(s).text)),
    dialogs: control ? c.dialogs.slice(0, 1).map(dialogView) : [],
    name: short(c.title),
    level: c.level,
    levels: c.levels,
    stats: statsView(c.stats),
    usage: c.usage && usageView(c.usage),
    commands: control && !reuseMenu
      ? c.commands
          .slice(0, 100)
          .map(({ name, description, source }) => ({ name, source, description: short(description ?? '') }))
      : [],
    model: c.model && modelView(c.model),
    models: control && !reuseMenu
      ? [
          ...c.models.filter((m) => m.id === c.model?.id && m.provider === c.model.provider),
          ...c.models.filter((m) => m.id !== c.model?.id || m.provider !== c.model.provider),
        ]
          .slice(0, 200)
          .map(modelView)
      : [],
    streaming: rowsForWire(c.streaming, 16000),
    rows: chunked ? [] : rowsForWire(c.archiveSize ? c.rows.slice(c.archiveSize) : c.rows),
  };
}
// Data received from a paired device still isn't trusted UI state.
const string = (v: unknown): v is string => typeof v === 'string';
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(string);
const finite = (v: unknown) => v == null || Number.isFinite(v);
function validModel(m: LiveModel) {
  return (
    !!m &&
    string(m.id) &&
    string(m.provider) &&
    (!m.name || string(m.name)) &&
    finite(m.contextWindow) &&
    (!m.input || strings(m.input)) &&
    (!m.thinkingLevelMap || Object.values(m.thinkingLevelMap).every((v) => v == null || string(v)))
  );
}
export function validRow(r: Row) {
  const t = r?.tool;
  return (
    !!r &&
    string(r.text) &&
    ['user', 'assistant', 'thinking', 'tool', 'note', 'error'].includes(r.kind) &&
    r.images === undefined &&
    (r.timestamp === undefined || Number.isSafeInteger(r.timestamp)) &&
    (r.attached === undefined || typeof r.attached === 'boolean') &&
    (!r.skill || string(r.skill)) &&
    (r.kind === 'tool'
      ? !!t &&
        string(t.id) &&
        string(t.batch) &&
        string(t.name) &&
        ['running', 'done', 'failed', 'unknown'].includes(t.state) &&
        finite(t.duration) &&
        (!t.args || Object.keys(t.args).length === 0)
      : !t)
  );
}
export function validView(v: View) {
  const stats = v?.stats,
    u = v?.usage;
  return (
    !!v &&
    Array.isArray(v.rows) &&
    v.rows.length <= 181 &&
    v.rows.every(validRow) &&
    Array.isArray(v.streaming) &&
    v.streaming.length <= 181 &&
    v.streaming.every(validRow) &&
    strings(v.queued) &&
    strings(v.levels) &&
    string(v.level) &&
    Array.isArray(v.models) &&
    v.models.length <= 200 &&
    v.models.every(validModel) &&
    (!v.model || validModel(v.model)) &&
    Array.isArray(v.commands) &&
    v.commands.every(
      (c) => c && string(c.name) && string(c.source) && (!c.description || string(c.description)),
    ) &&
    Array.isArray(v.dialogs) &&
    v.dialogs.length <= 1 &&
    v.dialogs.every(
      (q) =>
        q &&
        string(q.id) &&
        ['confirm', 'select', 'input', 'editor'].includes(q.method) &&
        (!q.options || strings(q.options)) &&
        [q.title, q.message, q.prefill, q.placeholder].every((s) => s == null || string(s)),
    ) &&
    finite(stats?.cost) &&
    (!stats?.tokens || Object.values(stats.tokens).every(finite)) &&
    (!stats?.contextUsage || Object.values(stats.contextUsage).every(finite)) &&
    (!u ||
      [u.input, u.output, u.cacheRead, u.cacheWrite, u.totalTokens, u.reasoning, u.cost?.total].every(finite))
  );
}
export function answerFields(method: string, options: string[] | undefined, fields: Record<string, unknown>) {
  if (fields?.cancelled === true) return { cancelled: true };
  if (method === 'confirm' && typeof fields?.confirmed === 'boolean') return { confirmed: fields.confirmed };
  if (
    typeof fields?.value === 'string' &&
    fields.value.length <= 64000 &&
    (method === 'input' || method === 'editor' || (method === 'select' && options?.includes(fields.value)))
  )
    return { value: fields.value };
  throw Error('Некорректный ответ');
}

// Cache in-flight results as well as completed ones. Retrying a command after
// a route switch must never enqueue the same prompt twice.
export class Commands {
  private entries = new Map<string, { time: number; result: Promise<Packet> }>();
  once(key: string, id: string, run: () => Promise<string | undefined>, now = Date.now()): Promise<Packet> {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Неверный номер команды');
    const tag = key + ':' + id;
    for (const [k, v] of this.entries) if (now - v.time > 360000) this.entries.delete(k);
    const previous = this.entries.get(tag);
    if (previous) return previous.result;
    if (this.entries.size >= 1024) throw Error('Слишком много команд');
    const result = Promise.resolve()
      .then(run)
      .then(
        (chat): Packet => ({ kind: 'ack', id, chat }),
        (e): Packet => ({
          kind: 'ack', id, error: short(e instanceof Error ? e.message : String(e), 1000),
          ...(e instanceof RejectedCommand ? { rejected: true } : {}),
        }),
      );
    this.entries.set(tag, { time: now, result });
    return result;
  }
}
