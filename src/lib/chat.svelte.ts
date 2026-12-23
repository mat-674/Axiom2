import { Channel, invoke } from '@tauri-apps/api/core';
import { SvelteSet } from 'svelte/reactivity';
import { attach, editedContent, promptContent, type Attachment } from './attachments.ts';
import { RejectedCommand, Rpc, type Wire } from './rpc.ts';
import { eventStream, type Fragment } from './event-stream.ts';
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
import type { Action, HistoryAction } from './device-protocol.ts';

const historyCommand = 'axiom-history-v1';
const proxyCommand = 'axiom-proxy-v1';
const providersCommand = 'axiom-providers-v1';

function queuedPrompts(steering: string[], followUp: string[]) {
  return [...steering, ...followUp].map((text) => promptText(splitSkill(text)));
}

const idleMs = 5 * 60_000;

// The object, not the selected view or Pi's eventually-created file, owns every
// callback for this conversation. A reconnect gets a fresh channel and generation.
export class Chat {
  readonly id = crypto.randomUUID();
  remote?: (action: Action, files?: Attachment[]) => Promise<void>;
  remoteControl = $state(false);
  canAttach = $state(true);
  remoteError = '';
  archiveSize = 0;
  earlier = $state<(() => Promise<void>) | undefined>();
  rowOffset = $state(0);
  private async control(action: Action) {
    try {
      this.error = '';
      await this.remote!(action);
    } catch (e) {
      this.error = errorText(e);
    }
  }
  readonly project: Project;
  readonly view = { top: 0, follow: true, limit: 80, first: 0, expanded: new SvelteSet<string>() };
  ready = $state(false);
  connecting = $state(false);
  private startingAt = $state(0);
  private cancelled = false;
  get mobileStart() {
    return this.startingAt;
  }
  cancelStart() {
    if (!this.startingAt || !this.connecting) return;
    this.cancelled = true;
    this.connection?.rpc.close();
  }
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
  historyActions = $state(false);
  private historyAck = '';
  private catalogCommands = new Set<string>();
  private catalogAck = '';
  proxyRevision = $state(0);
  addedProvider = $state('');
  private startingRetry = false;
  private rejected = $state.raw<{ message: string; files: Attachment[] }>();
  draft = $state('');
  mode = $state<'steer' | 'followUp'>('steer');
  attachments = $state.raw<Attachment[]>([]);
  retryDraft = $derived(
    !!this.rejected &&
      this.draft.trim() === this.rejected.message &&
      this.attachments === this.rejected.files,
  );
  hasDraft = $derived(!!this.draft || this.attachments.length > 0);
  rows = $state.raw<Row[]>([]);
  streaming = $state.raw<Row[]>([]);
  file = $state('');
  saved = $state.raw<Session>();
  name = $state('');
  title = $derived.by(() => {
    if (this.name) return this.name;
    // The disk index may still hold the first prompt of an abandoned branch.
    const first = this.rows.find((row) => row.kind === 'user');
    return (
      (first && promptText(first).split('\n\nФайл: "', 1)[0].slice(0, 100)) ||
      this.saved?.title ||
      'Новый чат'
    );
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
  private compactTimer = 0;
  private compactRetry = '';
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
    if (this.remote) return;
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
    this.endCompaction();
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
    this.historyActions = false;
    this.startingRetry = false;
    this.models = [];
    if (this.saved) {
      this.transcript = new Transcript();
      this.rows = [];
      this.streaming = [];
    }
    return this.closing;
  }
  async start() {
    if (this.remote || this.busy || this.ready) return;
    this.connecting = true;
    this.error = '';
    const { workspace, cwd } = this.project;
    this.proxyRevision = workspace.proxyRevision;
    this.addedProvider = workspace.addedProvider;
    this.cancelled = false;
    this.startingAt = workspace.runtimes.android ? Date.now() : 0;
    const previous = this.model;
    const previousLevel = this.level;
    // The disk index can lag behind the last turn, e.g. on an immediate reload.
    const file =
      this.saved?.file ?? (this.file && this.rows.some((r) => r.kind === 'user') ? this.file : null);
    try {
      await this.close();
      if (this.cancelled) return;
      const generation = crypto.randomUUID();
      const rpc = new Rpc(
        (record) => invoke<void>('send_pi', { record, generation }),
        workspace.runtimes.android ? 150000 : 30000,
      );
      this.connection = { rpc, generation };
      const events = new Channel<Wire | Fragment>();
      events.onmessage = eventStream<Wire>(
        (event) => {
          if (this.connection?.rpc !== rpc) return;
          if (event.type === 'response') rpc.receive(event);
          else this.event(event, rpc);
        },
        () => {
          if (this.connection?.rpc === rpc)
            this.error = 'Не удалось прочитать ответ Pi. Переподключитесь к чату.';
        },
      );
      await invoke('start_pi', {
        cwd,
        runtime: workspace.runtime,
        profile: workspace.profile,
        generation,
        file,
        events,
      });
      // Under TCG a cold Node process can take longer than the ordinary RPC
      // deadline. Wait on a single cancellable handshake, not six timers.
      const initial = workspace.runtimes.android
        ? await rpc.call<State>('get_state', {}, 15 * 60_000)
        : undefined;
      await this.snapshot(rpc, file, initial);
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
      if (this.cancelled) throw Error('Запуск отменён');
      if (this.connection?.rpc === rpc) this.ready = true;
    } catch (e) {
      if (!this.cancelled && !this.error) this.error = `Не удалось подключиться к Pi. ${errorText(e)}`;
      await this.close().catch(() => {});
    } finally {
      this.startingAt = 0;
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
  private async snapshot(rpc: Rpc, file: string | null, initial?: State) {
    const [state, history, catalog, levels, cmd, stats] = await Promise.all([
      initial ?? rpc.call<State>('get_state'),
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
    if (state.isCompacting) this.startCompaction();
    this.models = catalog.models;
    this.levels = levels.levels;
    this.historyActions = cmd.commands.some((c) => c.name === historyCommand && c.source === 'extension');
    this.catalogCommands = new Set(cmd.commands
      .filter((c) => c.source === 'extension' && (c.name === proxyCommand || c.name === providersCommand))
      .map((c) => c.name));
    this.commands = cmd.commands.filter((c) => c.name !== historyCommand && !this.catalogCommands.has(c.name));
    this.stats = stats;
    this.transcript = new Transcript();
    // Pi's get_messages omits everything summarized by compaction. Ask only
    // for the archived prefix of this branch; never feed it back to the model.
    if (history.messages[0]?.role === 'compactionSummary') {
      try {
        const archive = await rpc.call<{ messages: Message[] }>('get_entries', {}, 120000);
        if (rpc !== this.connection?.rpc) return;
        for (const msg of archive.messages) this.transcript.message(msg, true);
      } catch {
        if (rpc !== this.connection?.rpc) return;
        this.error = 'Pi не вернул историю до сжатия. Показан оставшийся контекст.';
      }
    }
    this.archiveSize = this.transcript.rows.length;
    for (const msg of history.messages) this.transcript.message(msg, true);
    this.rows = this.transcript.rows.slice();
    this.failed = this.rows.at(-1)?.kind === 'error';
    this.updateStream();
    if (this.file) await this.project.list();
  }
  // Only additive profile changes are hot-loaded. Replacing a URL or a key
  // still invalidates the worker so it cannot keep using an old model object.
  async refreshCatalog(kind: 'proxy' | 'providers') {
    const rpc = this.connection?.rpc;
    if (!rpc || this.remote || this.busy || !this.ready) return;
    const { workspace } = this.project;
    const direct = kind === 'providers';
    const command = direct ? providersCommand : proxyCommand;
    if (direct) this.addedProvider = workspace.addedProvider;
    else this.proxyRevision = workspace.proxyRevision;
    this.changing = true;
    this.catalogAck = '';
    try {
      // A slash command unknown to Pi would be sent to a model as a prompt.
      if (!this.catalogCommands.has(command)) throw Error('Не найдена команда обновления моделей');
      const response = await rpc.call<{ disposition: string }>(`refresh_${kind}`, {}, 20000);
      if (this.catalogAck !== command || response.disposition !== 'handled') throw Error('Pi не обновил модели');
      const catalog = await rpc.call<{ models: LiveModel[] }>('get_available_models');
      if (this.connection?.rpc !== rpc) return;
      this.models = catalog.models;
      if (direct && !this.models.some((m) => m.provider === this.addedProvider))
        throw Error('Pi не вернул модели нового провайдера');
      if (this.model?.provider === 'axiom-cliproxy') {
        this.model = this.models.find((m) => m.provider === 'axiom-cliproxy' && m.id === this.model?.id);
      }
    } catch (e) {
      if (this.connection?.rpc === rpc) {
        if (direct) {
          this.notify(`${errorText(e)}. Переподключаем Pi.`);
          await this.close();
        } else this.notify(`${errorText(e)}. Повторите обновление моделей.`);
      }
    } finally {
      this.changing = false;
      if (direct && !this.connection && this.foreground && workspace.local) void this.start();
    }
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
    if (this.remote)
      return this.control(
        typeof model === 'string'
          ? { op: 'level', level: model }
          : { op: 'select', model: model.id, provider: model.provider },
      );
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
    if (!this.canAttach) {
      this.error = 'Для отправки вложений обновите Axiom2 на устройстве выполнения.';
      return;
    }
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
    if (this.remote) {
      const files = this.attachments;
      if ((!message && !files.length) || this.sending || this.attaching) return;
      this.sending = true;
      this.error = '';
      this.rejected = undefined;
      this.draft = '';
      this.attachments = [];
      try {
        await this.remote({ op: 'prompt', text: message, mode: this.mode }, files);
      } catch (e) {
        if (e instanceof RejectedCommand && !this.running) this.rejected = { message, files };
        this.error = errorText(e);
        this.attachments = files;
        this.draft = [message, this.draft].filter(Boolean).join('\n');
      } finally {
        this.sending = false;
      }
      return;
    }
    await this.deliver(message, this.mode, true);
  }
  // Peer input is a separate submission. Never consume a local draft or its files.
  async deliver(message: string, mode: 'steer' | 'followUp', local = false, incoming: Attachment[] = []) {
    const files = local ? this.attachments : incoming;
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
    ) {
      if (!local) throw Error('Чат пока не готов к отправке');
      return;
    }
    if (
      !this.routable &&
      !this.commands.some((c) => c.source === 'extension' && message.split(/\s/, 1)[0] === `/${c.name}`)
    ) {
      if (!local) throw Error('Выберите доступную модель перед отправкой.');
      this.error = 'Выберите доступную модель перед отправкой.';
      return;
    }
    const settled = this.settled;
    this.sending = true;
    this.error = '';
    if (local) {
      this.rejected = undefined;
      this.draft = '';
      this.attachments = [];
    }
    try {
      const response = await rpc.call<{ disposition: string }>(
        'prompt',
        {
          ...promptContent(message, files, this.imagesAllowed),
          ...(this.running ? { streamingBehavior: mode } : {}),
        },
        300000,
      );
      if (response.disposition === 'handled') void this.refresh(rpc);
      // The ACK may arrive before agent_start, or after a very short run.
      if (response.disposition === 'started' && settled === this.settled) this.running = true;
    } catch (e) {
      if (!local) throw e;
      // A negative preflight ACK means Pi never accepted this user turn.
      // Never replay an ambiguous transport timeout as a new user message.
      if (e instanceof RejectedCommand && !this.running) this.rejected = { message, files };
      this.error = errorText(e);
      this.attachments = files;
      this.draft = [message, this.draft].filter(Boolean).join('\n');
    } finally {
      this.sending = false;
    }
  }
  async historyAction(action: HistoryAction) {
    if (!this.historyActions || !this.ready || this.busy || this.project.workspace.changing)
      throw Error('Чат пока не готов к отправке');
    if (!this.routable) throw Error('Выберите доступную модель перед отправкой.');
    const row =
      action.op === 'retry'
        ? this.rows.at(-1)
        : this.rows.find((r) => r.kind === 'user' && r.timestamp === action.timestamp);
    if (!row || row.timestamp !== action.timestamp || (action.op === 'retry' && row.kind !== 'error'))
      throw Error('История уже изменилась.');
    if (action.op === 'edit' && !action.text.trim()) throw Error('Введите текст сообщения.');
    this.sending = true;
    this.rejected = undefined;
    this.error = '';
    try {
      if (this.remote) return await this.remote(action);
      const rpc = this.connection!.rpc;
      const replacement =
        action.op === 'edit' ? editedContent(row, action.text.trim(), this.imagesAllowed) : null;
      const settled = this.settled;
      const command = async (op: HistoryAction['op'] | 'restore') => {
        const args = `${op} ${action.timestamp}`;
        this.historyAck = '';
        const result = await rpc.call<{ disposition: string }>('prompt', {
          message: `/${historyCommand} ${args}`,
        });
        if (result.disposition !== 'handled' || this.historyAck !== args)
          throw Error(this.error || 'Pi не подтвердил действие с историей.');
      };
      this.startingRetry = action.op === 'retry';
      await command(action.op);
      if (!replacement) {
        if (this.startingRetry && settled === this.settled) this.running = true;
        return;
      }
      // Re-read the selected branch (including any archived prefix) before
      // the new turn starts streaming. Never borrow or overwrite the draft.
      await this.snapshot(rpc, this.file || null);
      try {
        const ack = await rpc.call<{ disposition: string }>('prompt', replacement, 300000);
        if (ack.disposition === 'started' && settled === this.settled) this.running = true;
        if (ack.disposition === 'handled') void this.refresh(rpc);
      } catch (e) {
        // Preflight failed without appending a turn. An ambiguous timeout is
        // different: never move the leaf underneath a possibly active request.
        if (e instanceof RejectedCommand) {
          await command('restore');
          await this.snapshot(rpc, this.file || null);
        }
        throw e;
      }
    } catch (e) {
      this.startingRetry = false;
      throw e;
    } finally {
      this.sending = false;
    }
  }
  async abort() {
    if (this.remote) return this.control({ op: 'abort' });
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
    if (this.remote) return this.control({ op: 'answer', question: id, fields });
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
        if (e.statusKey === proxyCommand || e.statusKey === providersCommand) {
          this.catalogAck = e.statusText === 'ok' ? e.statusKey : '';
          break;
        }
        if (e.statusKey === historyCommand) {
          this.historyAck = str(e.statusText);
          break;
        }
        if (e.statusKey === 'axiom-compaction' && this.compactTimer) {
          this.compactRetry = str(e.statusText);
          break;
        }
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
  private startCompaction() {
    if (this.compactTimer) return;
    const start = Date.now();
    const tick = () => {
      const seconds = Math.floor((Date.now() - start) / 1000);
      this.phase = `${this.compactRetry || 'Сжатие контекста'} · ${seconds} с`;
    };
    tick();
    this.compactTimer = window.setInterval(tick, 1000);
  }
  private endCompaction() {
    window.clearInterval(this.compactTimer);
    this.compactTimer = 0;
    this.compactRetry = '';
    this.phase = '';
  }
  private event(e: Wire, rpc: Rpc) {
    switch (e.type) {
      case 'disconnected':
        this.endCompaction();
        rpc.close();
        this.connection = undefined;
        this.ready = this.running = false;
        this.dialogs = [];
        this.queued = [];
        this.error = typeof e.error === 'string' && e.error
          ? `Процесс Pi завершился: ${clean(e.error)}`
          : 'Процесс Pi завершился. Проверьте конфигурацию и подключитесь снова.';
        break;
      case 'agent_start':
        this.startingRetry = false;
        this.rejected = undefined;
        if (this.transcript.rows.at(-1)?.kind === 'error') {
          this.transcript.rows.pop();
          this.rows = this.transcript.rows.slice();
        }
        this.failed = false;
        this.running = true;
        this.phase = 'Pi работает';
        break;
      case 'agent_settled':
        this.startingRetry = false;
        this.settled++;
        this.running = false;
        this.endCompaction();
        this.unread = !this.foreground;
        if (!this.foreground) this.blur();
        void this.refresh(rpc);
        break;
      case 'auto_retry_start':
        this.phase = `Повтор ${e.attempt} из ${e.maxAttempts}`;
        break;
      case 'compaction_start':
        // Preflight compaction can precede agent_start and the prompt ACK.
        if (e.reason !== 'manual') this.running = true;
        this.startCompaction();
        break;
      case 'summarization_retry_scheduled':
        if (this.compactTimer) this.compactRetry = `Повтор сжатия ${e.attempt} из ${e.maxAttempts}`;
        break;
      case 'summarization_retry_finished':
        this.compactRetry = '';
        break;
      case 'compaction_end':
        this.endCompaction();
        if (this.running) this.phase = 'Pi работает';
        if (!e.aborted && e.errorMessage) this.error = `Ошибка сжатия: ${clean(String(e.errorMessage))}`;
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
        // pi.sendMessage starts asynchronously. A failure during preparation
        // can precede agent_start and has no corresponding agent_settled.
        if (this.startingRetry && e.event === 'send_message') {
          this.startingRetry = this.running = false;
          this.endCompaction();
        }
        this.error = String(e.error);
        break;
    }
  }
}
