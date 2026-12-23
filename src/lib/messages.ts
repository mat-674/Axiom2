import { imageUrl } from './attachments.ts';
import type { Usage } from './types.ts';

export interface Block {
  type: string;
  mimeType?: string;
  data?: string;
  text?: string;
  thinking?: string;
  redacted?: boolean;
  id?: string;
  name?: string;
  arguments?: unknown;
}
export interface Message {
  role: string;
  timestamp?: number;
  usage?: Usage;
  content?: string | Block[];
  display?: boolean;
  output?: string;
  summary?: string;
  command?: string;
  stopReason?: string;
  errorMessage?: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
}
export type Delta = {
  type: string;
  id?: string;
  contentIndex: number;
  delta?: string;
  content?: string;
  toolName?: string;
};
export type ToolEvent = {
  type: string;
  toolCallId: string;
  toolName?: string;
  args?: unknown;
  result?: Message;
  partialResult?: Message;
  durationMs?: number;
  isError?: boolean;
};
export type Row = {
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'error' | 'note';
  text: string;
  skill?: string;
  timestamp?: number;
  attached?: boolean;
  images?: string[];
  tool?: {
    id: string;
    batch: string;
    name: string;
    args: unknown;
    state: 'running' | 'done' | 'failed' | 'unknown';
    duration?: number;
  };
};

export const clean = (s: string) => s.replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '');
function content(m?: Message): string {
  if (!m?.content) return '';
  return typeof m.content === 'string'
    ? m.content
    : m.content.map((b) => (b.type === 'image' ? '[Изображение]' : (b.text ?? ''))).join('\n');
}

// Pi expands /skill:name before emitting or storing the user message. Only fold a complete envelope.
const skillBlock =
  /^<skill name="([^"\r\n]+)" location="[^"\r\n]+">\r?\n.*?\r?\n<\/skill>(?:\r?\n\r?\n(.*))?$/s;
export function splitSkill(text: string) {
  const match = skillBlock.exec(text);
  return match ? { skill: match[1], text: match[2] ?? '' } : { text };
}

export function promptText({ skill, text }: Pick<Row, 'skill' | 'text'>) {
  return skill ? `/skill:${skill}${text ? ` ${text}` : ''}` : text;
}

// Final messages and history use the same path. Intermediate delta state never enters the transcript.
export class Transcript {
  rows: Row[] = [];
  private index = new Map<string, number>();
  private partial: Row[] = [];
  private step = 0;
  usage?: Usage & { live: boolean };

  delta(event: Delta, usage?: Usage) {
    // Pi sends cumulative snapshots, not increments. Some APIs only report at message_end.
    if (usage?.totalTokens) this.usage = { ...usage, live: true };
    const i = event.contentIndex;
    if (event.type === 'thinking_start') {
      this.partial[i] = { kind: 'thinking', text: '' };
    } else if (event.type === 'toolcall_start') {
      // All pending calls in a single assistant message belong to one batch.
      this.partial[i] = {
        kind: 'tool',
        text: '',
        tool: {
          id: event.id || `pending:${i}`,
          batch: `step:${this.step}`,
          name: event.toolName || 'инструмент',
          args: undefined,
          state: 'running',
        },
      };
    } else if (['text_delta', 'thinking_delta', 'text_end', 'thinking_end'].includes(event.type)) {
      this.partial[i] = {
        kind: event.type.startsWith('thinking') ? 'thinking' : 'assistant',
        text: event.content ?? (this.partial[i]?.text ?? '') + (event.delta ?? ''),
      };
    }
  }
  streaming() {
    return this.partial.filter((row) => row?.text || row?.tool);
  }

  message(m: Message, historical = false) {
    const stamp = Number.isSafeInteger(m.timestamp) ? { timestamp: m.timestamp } : {};
    if (m.role === 'assistant') {
      this.partial = [];
      const usage = m.usage?.totalTokens ? m.usage : this.usage?.live ? this.usage : undefined;
      this.usage = usage && { ...usage, live: false };
      // A partial tool call from an API failure was never executed. Don't
      // represent it as a running operation, or partial text as an answer.
      if (m.stopReason === 'error') {
        this.rows.push({ kind: 'error', text: m.errorMessage || 'Ошибка провайдера', ...stamp });
        return;
      }
      const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: content(m) }];
      const batch = `step:${this.step++}`;
      for (const b of blocks) {
        if (b.type === 'text' && b.text) this.rows.push({ kind: 'assistant', text: b.text });
        if (b.type === 'thinking' && !b.redacted && b.thinking)
          this.rows.push({ kind: 'thinking', text: b.thinking });
        if (b.type === 'toolCall' && b.id) {
          this.tool(
            { type: 'tool_execution_start', toolName: b.name, toolCallId: b.id, args: b.arguments },
            historical,
            batch,
          );
        }
      }
      if (m.stopReason === 'aborted') this.rows.push({ kind: 'note', text: 'Ответ остановлен' });
    } else if (m.role === 'user') {
      const images: string[] = [];
      const text = Array.isArray(m.content)
        ? m.content
            .flatMap((block) => {
              const url = imageUrl(block);
              if (url) {
                images.push(url);
                return [];
              }
              return block.type === 'image' ? '[Изображение]' : (block.text ?? '');
            })
            .join('\n')
        : content(m);
      this.usage = undefined;
      this.rows.push({ kind: 'user', ...stamp, ...splitSkill(text), ...(images.length ? { images } : {}) });
    } else if (m.role === 'toolResult' && m.toolCallId) {
      this.tool({
        type: 'tool_execution_end',
        toolCallId: m.toolCallId,
        toolName: m.toolName,
        result: m,
        isError: m.isError,
      });
    } else if (m.role === 'custom' && m.display) this.rows.push({ kind: 'note', text: content(m) });
    else if (m.role === 'bashExecution')
      this.rows.push({ kind: 'note', text: `$ ${m.command}\n${m.output}` });
    else if (m.summary) this.rows.push({ kind: 'note', text: `Резюме · ${m.summary}` });
  }

  tool(e: ToolEvent, historical = false, batch?: string) {
    let pos = this.index.get(e.toolCallId) ?? this.rows.length;
    // Providers can reuse a call ID across steps. A new declaration owns
    // subsequent results, while updates to the same call stay in place.
    const previous = this.rows[pos]?.tool?.batch;
    if (batch && previous?.startsWith('step:') && previous !== batch) pos = this.rows.length;
    const existing = this.rows[pos];
    this.index.set(e.toolCallId, pos);
    const result = e.result ?? e.partialResult;
    this.rows[pos] = {
      kind: 'tool',
      text: result ? clean(content(result)) : (existing?.text ?? ''),
      tool: {
        name: e.toolName ?? existing?.tool?.name ?? 'tool',
        id: e.toolCallId,
        batch: batch ?? existing?.tool?.batch ?? `result:${e.toolCallId}`,
        args: e.args ?? existing?.tool?.args,
        state:
          e.type === 'tool_execution_end'
            ? e.isError
              ? 'failed'
              : 'done'
            : existing?.tool?.state === 'done' || existing?.tool?.state === 'failed'
              ? existing.tool.state
              : historical
                ? 'unknown'
                : 'running',
        duration: e.durationMs ?? existing?.tool?.duration,
      },
    };
  }
}
