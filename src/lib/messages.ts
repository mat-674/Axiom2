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
  contentIndex: number;
  delta?: string;
  content?: string;
  toolName?: string;
};
export type ToolEvent = {
  type: string;
  toolCallId: string;
  toolName: string;
  args?: unknown;
  result?: Message;
  partialResult?: Message;
  durationMs?: number;
  isError?: boolean;
};
export type Row = {
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'error' | 'note' | 'usage';
  usage?: Usage;
  text: string;
  images?: string[];
  historical?: boolean;
  tool?: {
    id: string;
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

// Final messages and history use the same path. Intermediate delta state never enters the transcript.
export class Transcript {
  rows: Row[] = [];
  private index = new Map<string, number>();
  private partial: Row[] = [];
  private usage?: Usage;

  delta(event: Delta, usage?: Usage) {
    // Pi sends cumulative snapshots, not increments. Some APIs only report at message_end.
    if (usage?.totalTokens) this.usage = usage;
    const i = event.contentIndex;
    if (event.type === 'thinking_start') {
      this.partial[i] = { kind: 'thinking', text: '' };
    } else if (event.type === 'toolcall_start') {
      this.partial[i] = { kind: 'note', text: `Подготовка · ${event.toolName || 'инструмент'}` };
    } else if (['text_delta', 'thinking_delta', 'text_end', 'thinking_end'].includes(event.type)) {
      this.partial[i] = {
        kind: event.type.startsWith('thinking') ? 'thinking' : 'assistant',
        text: event.content ?? (this.partial[i]?.text ?? '') + (event.delta ?? ''),
      };
    }
  }
  streaming() {
    const rows = this.partial.filter((row) => row?.text);
    if (this.usage) rows.push({ kind: 'usage', text: '', usage: this.usage });
    return rows;
  }

  message(m: Message, historical = false) {
    if (m.role === 'assistant') {
      this.partial = [];
      this.usage = undefined;
      const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: content(m) }];
      for (const b of blocks) {
        if (b.type === 'text' && b.text) this.rows.push({ kind: 'assistant', text: b.text });
        if (b.type === 'thinking' && !b.redacted && b.thinking)
          this.rows.push({ kind: 'thinking', text: b.thinking, historical });
        if (b.type === 'toolCall' && b.id)
          this.tool(
            { type: 'tool_execution_start', toolName: b.name ?? 'tool', toolCallId: b.id, args: b.arguments },
            historical,
          );
      }
      if (m.usage?.totalTokens) this.rows.push({ kind: 'usage', text: '', usage: m.usage });
      if (m.stopReason === 'error')
        this.rows.push({ kind: 'error', text: m.errorMessage || 'Ошибка провайдера' });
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
      this.rows.push({ kind: 'user', text, ...(images.length ? { images } : {}) });
    } else if (m.role === 'toolResult' && m.toolCallId) {
      this.tool({
        type: 'tool_execution_end',
        toolCallId: m.toolCallId,
        toolName: m.toolName ?? 'tool',
        result: m,
        isError: m.isError,
      });
    } else if (m.role === 'custom' && m.display) this.rows.push({ kind: 'note', text: content(m) });
    else if (m.role === 'bashExecution')
      this.rows.push({ kind: 'note', text: `$ ${m.command}\n${m.output}` });
    else if (m.summary) this.rows.push({ kind: 'note', text: `Резюме · ${m.summary}` });
  }

  tool(e: ToolEvent, historical = false) {
    const pos = this.index.get(e.toolCallId) ?? this.rows.length;
    const existing = this.rows[pos];
    this.index.set(e.toolCallId, pos);
    const result = e.result ?? e.partialResult;
    this.rows[pos] = {
      kind: 'tool',
      text: result ? clean(content(result)) : (existing?.text ?? ''),
      tool: {
        name: e.toolName,
        id: e.toolCallId,
        args: e.args ?? existing?.tool?.args,
        state:
          e.type === 'tool_execution_end'
            ? e.isError
              ? 'failed'
              : 'done'
            : historical
              ? 'unknown'
              : 'running',
        duration: e.durationMs ?? existing?.tool?.duration,
      },
    };
  }
}
