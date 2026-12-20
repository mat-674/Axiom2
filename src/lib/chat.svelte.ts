import { Channel, invoke } from '@tauri-apps/api/core';
import { SvelteSet } from 'svelte/reactivity';
import { attach, promptContent, type Attachment } from './attachments.ts';
import { Rpc, type Wire } from './rpc.ts';
import {
  clean,
  promptText,
  splitSkill,
  Transcript,
  type Row,
  type Message,
  type Delta,
  type ToolEvent,
} from './messages.ts';
import {
  basename,
  errorText,
  type Command,
  type Dialog,
  type LiveModel,
  type Session,
  type State,
  type Stats,
  type Usage,
} from './types.ts';
import type { Project } from './workspace.svelte.ts';

function queuedPrompts(steering: string[], followUp: string[]) {
  return [...steering, ...followUp].map((text) => promptText(splitSkill(text)));
}

const idleMs = 5 * 60_000;

// The object, not the selected view or Pi's eventually-created file, owns every
// callback for this conversation. A reconnect gets a fresh channel and generation.
export class Chat {
  readonly id = crypto.randomUUID();
  readonly project: Project;
  readonly view = { top: 0, follow: true, limit: 80, first: 0, expanded: new SvelteSet<string>() };
  ready = $state(false);
  connecting = $state(false);
  running = $state(false);
  sending = $state(false);
  changing = $state(false);
  attaching = $state(false);
  stopping = $state(false);
  dialogs = $state<Dialog[]>([]);
  queued = $state<string[]>([]);
  busy = $derived(
    this.running ||
      this.connecting ||
      this.sending ||
      this.changing ||
      this.attaching ||
      this.stopping ||
      !!this.dialogs.length ||
      !!this.queued.length,
  );
  phase = $state('');
  error = $state('');
  unread = $state(false);
  failed = $state(false);
  draft = $state('');
  mode = $state<'steer' | 'followUp'>('steer');
  attachments = $state.raw<Attachment[]>([]);
  hasDraft = $derived(!!this.draft || this.attachments.length > 0);
  rows = $state.raw<Row[]>([]);
  streaming = $state.raw<Row[]>([]);
  file = $state('');
  saved = $state.raw<Session>();
  name = $state('');
  title = $derived.by(() => {
    const title = this.name || this.saved?.title;
    if (title) return title;
    const first = this.rows.find((row) => row.kind === 'user');
    return (first && promptText(first).split('\n\nФайл: "', 1)[0].slice(0, 80)) || 'Новый чат';
  });
  blank = $derived(!this.saved && !this.rows.length && !this.streaming.length && !this.busy && !this.error);
  indicator = $derived(
    this.dialogs.length
      ? 'waiting'
      : this.error || this.failed
        ? 'error'
        : this.running || this.sending || this.connecting
          ? 'running'
          : this.unread
            ? 'done'
            : '',
  );
  models = $state.raw<LiveModel[]>([]);
  model = $state.raw<LiveModel | undefined>();
  routable = $derived(
    this.models.some((m) => m.id === this.model?.id && m.provider === this.model?.provider),
  );
  imagesAllowed = $derived(this.routable && !!this.model?.input?.includes('image'));
  levels = $state<string[]>([]);
  level = $state('');
  commands = $state.raw<Command[]>([]);
  stats = $state.raw<Stats>({});
  usage = $state.raw<Transcript['usage']>();
  statuses = $state<Record<string, string>>({});
  widgets = $state<Record<string, string>>({});
  private connection?: { rpc: Rpc; generation: string };
  private closing = Promise.resolve();
  private transcript = new Transcript();
  private streamTimer = 0;
  private idleTimer = 0;
  private settled = 0;
  private notification = '';

  constructor(project: Project, session?: Session, inherit?: Chat) {
    this.project = project;
    this.file = session?.file ?? '';
    this.saved = session;
    if (!session && inherit) {
      this.model = inherit.model;
      this.level = inherit.level;
    }
  }

  private get foreground() {
    return this.project.workspace.active === this;
  }
  private notify(text: string) {
    if (this.foreground) this.project.workspace.notify(text);
    else {
      this.notification = text;
      this.unread = true;
    }
  }
  focus() {
    clearTimeout(this.idleTimer);
    this.unread = false;
    if (this.notification) {
      this.project.workspace.notify(this.notification);
      this.notification = '';
    }
    if (this.project.removing && this.file === this.project.removing) return;
    if (!this.ready && !this.connecting) return this.start();
  }
  blur() {
    clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => {
      if (this.foreground || !this.connection) return;
      // Never discard an in-flight turn, question or transcript not yet persisted by Pi.
      if (this.busy || (!this.saved && this.rows.length)) this.blur();
      else void this.close().catch((e) => (this.error = errorText(e)));
    }, idleMs);
  }
  close() {
    clearTimeout(this.idleTimer);
    clearTimeout(this.streamTimer);
    this.streamTimer = 0;
    const old = this.connection;
    this.connection = undefined;
    this.ready = false;
    old?.rpc.close();
    if (old) this.closing = invoke<void>('stop_pi', { generation: old.generation });
    this.statuses = {};
    this.widgets = {};
    this.dialogs = [];
    this.commands = [];
    this.models = [];
    if (this.saved) {
      this.transcript = new Transcript();
      this.rows = [];
      this.streaming = [];
    }
    return this.closing;
  }
  async start() {
    if (this.busy || this.ready) return;
    this.connecting = true;
    this.error = '';
    const { workspace, cwd } = this.project;
    const previous = this.model;
    const previousLevel = this.level;
    // The disk index can lag behind the last turn, e.g. on an immediate reload.
    const file =
      this.saved?.file ?? (this.file && this.rows.some((r) => r.kind === 'user') ? this.file : null);
    try {
      await this.close();
      const generation = crypto.randomUUID();
      const rpc = new Rpc((record) => invoke<void>('send_pi', { record, generation }));
      this.connection = { rpc, generation };
      const events = new Channel<Wire>();
      events.onmessage = (event) => {
        if (this.connection?.rpc !== rpc) return;
        if (event.type === 'response') rpc.receive(event);
        else this.event(event, rpc);
      };
      await invoke('start_pi', {
        cwd,
        runtime: workspace.runtime,
        profile: workspace.profile,
        generation,
        file,
        events,
      });
      await this.snapshot(rpc, file);
      if (previous) {
        if (this.models.some((m) => m.id === previous.id && m.provider === previous.provider)) {
          if (previous.id !== this.model?.id || previous.provider !== this.model?.provider)
            await this.applyModel(rpc, previous);
          if (previousLevel !== this.level && this.levels.includes(previousLevel)) {
            await rpc.call('set_thinking_level', { level: previousLevel });
            this.level = previousLevel;
          }
        } else {
          this.model = undefined;
          this.error = 'Предыдущая модель недоступна. Выберите другую перед отправкой.';
        }
      }
      if (this.connection?.rpc === rpc) this.ready = true;
    } catch (e) {
      this.error = `Не удалось подключиться к Pi. ${errorText(e)}`;
      await this.close().catch(() => {});
    } finally {
      this.connecting = false;
      if (!this.foreground && this.ready) this.blur();
    }
  }
  private state(s: State) {
    this.file = basename(s.sessionFile || '');
    this.name = s.sessionName ?? '';
    this.model = s.model ?? undefined;
    this.level = s.thinkingLevel || 'off';
  }
  private async snapshot(rpc: Rpc, file: string | null) {
    const [state, history, catalog, levels, cmd, stats] = await Promise.all([
      rpc.call<State>('get_state'),
      rpc.call<{ messages: Message[] }>('get_messages'),
      rpc.call<{ models: LiveModel[] }>('get_available_models'),
      rpc.call<{ levels: string[] }>('get_available_thinking_levels'),
      rpc.call<{ commands: Command[] }>('get_commands'),
      rpc.call<Stats>('get_session_stats'),
    ]);
    if (file && basename(state.sessionFile || '') !== file)
      throw Error('Pi открыл другую сессию. Проверьте историю проекта.');
    this.state(state);
    this.running = state.isStreaming || state.isCompacting;
    this.models = catalog.models;
    this.levels = levels.levels;
    this.commands = cmd.commands;
    this.stats = stats;
    this.transcript = new Transcript();
    for (const msg of history.messages) this.transcript.message(msg, true);
    this.rows = this.transcript.rows.slice();
    this.updateStream();
    if (this.file) await this.project.list();
  }
  private async refresh(rpc: Rpc) {
    try {
      const [state, stats] = await Promise.all([
        rpc.call<State>('get_state'),
        rpc.call<Stats>('get_session_stats'),
      ]);
      if (rpc !== this.connection?.rpc || this.connecting || this.changing) return;
      this.state(state);
      this.stats = stats;
      if (this.file) await this.project.list();
    } catch (e) {
      if (rpc === this.connection?.rpc) this.notify(errorText(e));
    }
  }
  async releaseForDelete() {
    if (this.busy) return false;
    this.changing = true;
    try {
      const rpc = this.connection?.rpc;
      // A real session clear (unlike merely viewing a different chat) is vetoable.
      if (rpc && (await rpc.call<{ cancelled: boolean }>('new_session', {}, 180000)).cancelled) return false;
      await this.close();
      return true;
    } finally {
      this.changing = false;
    }
  }
  private async applyModel(rpc: Rpc, model: LiveModel) {
    this.model = await rpc.call<LiveModel>('set_model', { provider: model.provider, modelId: model.id });
    this.levels = (await rpc.call<{ levels: string[] }>('get_available_thinking_levels')).levels;
    this.state(await rpc.call<State>('get_state'));
  }
  async select(model: LiveModel | string) {
    const rpc = this.connection?.rpc;
    if (!rpc || this.busy || !this.ready) return;
    this.changing = true;
    this.error = '';
    try {
      if (typeof model === 'string') {
        await rpc.call('set_thinking_level', { level: model });
        this.state(await rpc.call<State>('get_state'));
      } else await this.applyModel(rpc, model);
    } catch (e) {
      this.error = errorText(e);
    } finally {
      this.changing = false;
    }
  }
  async attachFiles(files: File[]) {
    if (!files.length || !this.ready || this.attaching || this.connecting || this.changing || this.sending)
      return;
    this.attaching = true;
    this.error = '';
    try {
      this.attachments = await attach(this.attachments, files, this.imagesAllowed);
    } catch (e) {
      this.error = errorText(e);
    } finally {
      this.attaching = false;
    }
  }
  async submit() {
    const message = this.draft.trim();
    const files = this.attachments;
    const rpc = this.connection?.rpc;
    if (
      (!message && !files.length) ||
      !this.ready ||
      !rpc ||
      this.sending ||
      this.attaching ||
      this.changing ||
      this.connecting ||
      this.stopping ||
      this.project.workspace.changing
    )
      return;
    if (
      !this.routable &&
      !this.commands.some((c) => c.source === 'extension' && message.split(/\s/, 1)[0] === `/${c.name}`)
    ) {
      this.error = 'Выберите доступную модель перед отправкой.';
      return;
    }
    const settled = this.settled;
    this.sending = true;
    this.error = '';
    this.draft = '';
    this.attachments = [];
    try {
      const response = await rpc.call<{ disposition: string }>(
        'prompt',
        {
          ...promptContent(message, files, this.imagesAllowed),
          ...(this.running ? { streamingBehavior: this.mode } : {}),
        },
        300000,
      );
      if (response.disposition === 'handled') void this.refresh(rpc);
      // The ACK may arrive before agent_start, or after a very short run.
      if (response.disposition === 'started' && settled === this.settled) this.running = true;
    } catch (e) {
      this.error = errorText(e);
      this.attachments = files;
      this.draft = [message, this.draft].filter(Boolean).join('\n');
    } finally {
      this.sending = false;
    }
  }
  async abort() {
    const rpc = this.connection?.rpc;
    if (!rpc || !this.running || this.stopping) return;
    this.stopping = true;
    try {
      const pending = await rpc.call<{ steering: string[]; followUp: string[] }>('clear_queue');
      const drafts = queuedPrompts(pending.steering, pending.followUp);
      this.draft = [...drafts, this.draft].filter(Boolean).join('\n');
      await rpc.call('abort');
    } catch (e) {
      this.error = errorText(e);
    } finally {
      this.stopping = false;
    }
  }
  async answer(id: string, fields: Record<string, unknown>) {
    if (!this.dialogs.some((q) => q.id === id)) return;
    this.dialogs = this.dialogs.filter((q) => q.id !== id);
    try {
      await this.connection?.rpc.reply(id, fields);
    } catch (e) {
      this.error = errorText(e);
    }
  }
  private ui(e: Wire) {
    const str = (v: unknown) => clean(String(v ?? ''));
    switch (e.method) {
      case 'confirm':
      case 'input':
      case 'editor':
      case 'select': {
        const dialog = e as unknown as Dialog;
        this.dialogs.push(dialog);
        if (!this.foreground && this.file && this.project.removing === this.file)
          this.project.workspace.notify(
            `Для удаления чата «${this.title}» ответьте в нём на запрос расширения.`,
          );
        if (dialog.timeout)
          setTimeout(() => (this.dialogs = this.dialogs.filter((q) => q.id !== dialog.id)), dialog.timeout);
        break;
      }
      case 'setStatus':
        this.statuses[String(e.statusKey)] = str(e.statusText);
        break;
      case 'setWidget':
        this.widgets[String(e.widgetKey)] = Array.isArray(e.widgetLines)
          ? e.widgetLines.map(str).join('\n')
          : '';
        break;
      case 'set_editor_text':
        this.draft = str(e.text);
        break;
      case 'notify':
        this.notify(str(e.message));
        break;
    }
  }
  private updateStream() {
    clearTimeout(this.streamTimer);
    this.streamTimer = 0;
    this.streaming = this.transcript.streaming();
    this.usage = this.transcript.usage;
  }
  private event(e: Wire, rpc: Rpc) {
    switch (e.type) {
      case 'disconnected':
        rpc.close();
        this.connection = undefined;
        this.ready = this.running = false;
        this.dialogs = [];
        this.queued = [];
        this.error = 'Процесс Pi завершился. Проверьте конфигурацию и подключитесь снова.';
        break;
      case 'agent_start':
        this.failed = false;
        this.running = true;
        this.phase = 'Pi работает';
        break;
      case 'agent_settled':
        this.settled++;
        this.running = false;
        this.phase = '';
        this.unread = !this.foreground;
        if (!this.foreground) this.blur();
        void this.refresh(rpc);
        break;
      case 'auto_retry_start':
        this.phase = `Повтор ${e.attempt} из ${e.maxAttempts}`;
        break;
      case 'compaction_start':
        this.phase = 'Сжатие контекста';
        break;
      case 'compaction_end':
        this.phase = 'Pi работает';
        break;
      case 'queue_update':
        this.queued = queuedPrompts(e.steering as string[], e.followUp as string[]);
        break;
      case 'message_update': {
        const delta = e.assistantMessageEvent as Delta;
        this.transcript.delta(delta, e.usage as Usage | undefined);
        if (delta.type.endsWith('_end') || delta.delta?.includes('\n\n')) this.updateStream();
        else if (!this.streamTimer) this.streamTimer = window.setTimeout(() => this.updateStream(), 120);
        break;
      }
      case 'message_end': {
        const message = e.message as Message;
        if (message.role === 'assistant') this.failed = message.stopReason === 'error';
        this.transcript.message(message);
        this.updateStream();
        this.rows = this.transcript.rows.slice();
        break;
      }
      case 'tool_execution_start':
      case 'tool_execution_end':
      case 'tool_execution_update':
        this.transcript.tool(e as unknown as ToolEvent);
        this.rows = this.transcript.rows.slice();
        break;
      case 'session_info_changed':
        this.name = String(e.name ?? '');
        break;
      case 'thinking_level_changed':
        this.level = String(e.level);
        break;
      case 'extension_ui_request':
        this.ui(e);
        break;
      case 'extension_error':
        this.error = String(e.error);
        break;
    }
  }
}
