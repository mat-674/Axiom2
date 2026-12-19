import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { stopTerminals } from './terminal.svelte.ts';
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
  type Provider,
  type Profile,
  type Runtime,
  type Runtimes,
  type Session,
  type State,
  type Stats,
  type Usage,
} from './types.ts';

function queuedPrompts(steering: string[], followUp: string[]) {
  return [...steering, ...followUp].map((text) => promptText(splitSkill(text)));
}

// Keep the unscoped recent-folder key for the shared terminal profile.
const recentKey = (profile: Profile) => (profile === 'shared' ? 'recent' : 'recent:axiom');
function recentFolders(profile: Profile): string[] {
  try {
    return JSON.parse(localStorage.getItem(recentKey(profile)) || '[]')
      .filter((s: unknown) => typeof s === 'string')
      .slice(0, 8);
  } catch {
    return [];
  }
}

class Workspace {
  cwd = $state('');
  profile = $state<Profile>(localStorage.getItem('piProfile') === 'shared' ? 'shared' : 'axiom');
  profileName = $derived(this.profile === 'shared' ? 'Общий с терминалом' : 'Профиль Axiom2');
  recent = $state<string[]>(recentFolders(this.profile));
  runtime = $state<Runtime>('bundled');
  runtimes = $state<Runtimes>({ system: false, bundled: false });
  ready = $state(false);
  connecting = $state(false);
  switching = $state(false);
  running = $state(false);
  sending = $state(false);
  changing = $state(false);
  indexing = $state('');
  attaching = $state(false);
  busy = $derived(this.running || this.connecting || this.sending || this.changing || this.attaching);
  phase = $state('');
  error = $state('');
  draft = $state('');
  attachments = $state.raw<Attachment[]>([]);
  hasDraft = $derived(!!this.draft || this.attachments.length > 0);
  rows = $state.raw<Row[]>([]);
  streaming = $state.raw<Row[]>([]);
  sessions = $state.raw<Session[]>([]);
  file = $state('');
  name = $state('');
  title = $derived.by(() => {
    const title = this.name || this.sessions.find((s) => s.file === this.file)?.title;
    if (title) return title;
    const first = this.rows.find((row) => row.kind === 'user');
    return (first && promptText(first).split('\n\nФайл: "', 1)[0].slice(0, 80)) || 'Новый чат';
  });
  models = $state.raw<LiveModel[]>([]);
  model = $state.raw<LiveModel | undefined>();
  routable = $derived(
    this.models.some((m) => m.id === this.model?.id && m.provider === this.model?.provider),
  );
  imagesAllowed = $derived(this.routable && !!this.model?.input?.includes('image'));
  levels = $state<string[]>([]);
  level = $state('');
  commands = $state.raw<Command[]>([]);
  providers = $state.raw<Provider[]>([]);
  stats = $state.raw<Stats>({});
  usage = $state.raw<Transcript['usage']>();
  dialogs = $state<Dialog[]>([]);
  statuses = $state<Record<string, string>>({});
  widgets = $state<Record<string, string>>({});
  queued = $state<string[]>([]);
  toast = $state('');
  private toastTimer?: ReturnType<typeof setTimeout>;
  private rpc?: Rpc;
  private transcript = new Transcript();
  private streamTimer = 0;
  private channel?: Channel<Wire>;
  private drafts = new Map<string, { text: string; attachments: Attachment[] }>();
  private saveDraft() {
    if (!this.file) return;
    if (this.hasDraft) this.drafts.set(this.file, { text: this.draft, attachments: this.attachments });
    else this.drafts.delete(this.file);
  }
  private restoreDraft() {
    const draft = this.drafts.get(this.file);
    this.draft = draft?.text ?? '';
    this.attachments = draft?.attachments ?? [];
    this.drafts.delete(this.file);
  }
  private sessionEpoch = 0;

  notify(text: string) {
    this.toast = text;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (this.toast = ''), 4500);
  }
  async init() {
    if (!isTauri()) {
      this.error = 'Откройте десктопную версию Axiom2 для работы с Pi.';
      return;
    }
    try {
      await this.readRuntimes();
      this.runtime =
        this.runtimes.system && (!this.runtimes.bundled || localStorage.getItem('runtime') === 'system')
          ? 'system'
          : 'bundled';
      await this.readProviders();
    } catch (e) {
      this.error = errorText(e);
    }
  }
  async readRuntimes() {
    this.runtimes = await invoke<Runtimes>('runtimes');
  }
  async readProviders() {
    const profile = this.profile;
    const providers = await invoke<Provider[]>('providers', { profile });
    if (profile === this.profile) this.providers = providers;
  }
  async useProfile(profile: Profile) {
    if (this.busy || this.profile === profile) return;
    this.changing = true;
    this.error = '';
    try {
      // A profile switch must not resume a terminal session or load its plugins implicitly.
      await stopTerminals();
      await this.closeProject();
      this.drafts.clear();
      this.providers = [];
      this.profile = profile;
      this.recent = recentFolders(profile);
      localStorage.setItem('piProfile', profile);
      await this.readProviders();
    } catch (e) {
      this.error = errorText(e);
    } finally {
      this.changing = false;
    }
  }
  private async closeProject() {
    this.sessionEpoch++;
    this.channel = undefined;
    this.rpc?.close();
    this.rpc = undefined;
    this.ready = false;
    await invoke('stop_pi');
    this.reset();
    this.sessions = [];
    this.attachments = [];
    this.draft = this.cwd = this.toast = this.error = '';
  }
  async removeProject(path: string) {
    if (!path || this.busy || this.indexing === path) return;
    this.changing = true;
    try {
      if (path === this.cwd) {
        const file = this.file;
        await this.closeProject();
        this.drafts.delete(file);
      }
      this.recent = this.recent.filter((entry) => entry !== path);
      localStorage.setItem(recentKey(this.profile), JSON.stringify(this.recent));
      this.notify('Проект убран из списка. Папка и чаты сохранены.');
    } catch (e) {
      this.error = errorText(e);
    } finally {
      this.changing = false;
    }
  }
  providerName(id: string) {
    return this.providers.find((p) => p.id === id)?.name ?? id;
  }

  async chooseFolder() {
    if (this.busy) return;
    try {
      const folder = await open({ directory: true, multiple: false, title: 'Открыть проект в Axiom2' });
      if (folder) await this.connect(folder);
    } catch (e) {
      this.error = errorText(e);
    }
  }
  async useRuntime(runtime: Runtime) {
    if (this.busy) return;
    this.runtime = runtime;
    localStorage.setItem('runtime', runtime);
    if (this.cwd) await this.connect(this.cwd, true);
  }
  private reset() {
    this.transcript = new Transcript();
    this.rows = [];
    this.streaming = [];
    this.queued = [];
    this.statuses = {};
    this.widgets = {};
    this.dialogs = [];
    this.name = '';
    this.file = '';
    this.stats = {};
    this.usage = undefined;
    this.phase = '';
    this.models = [];
    this.model = undefined;
    this.levels = [];
    this.commands = [];
    clearTimeout(this.streamTimer);
    this.streamTimer = 0;
  }
  async connect(cwd: string, resume = false) {
    if (this.busy || !cwd) return;
    this.connecting = true;
    this.ready = false;
    this.error = '';
    this.sessionEpoch++;
    const previous = this.model;
    const previousLevel = this.level;
    if (!resume) {
      this.saveDraft();
      this.attachments = [];
      this.draft = '';
      this.sessions = [];
    }
    this.cwd = cwd;
    this.rpc?.close();
    this.reset();
    const generation = crypto.randomUUID();
    const rpc = new Rpc((record) => invoke<void>('send_pi', { record, generation }));
    this.rpc = rpc;
    const events = new Channel<Wire>();
    this.channel = events;
    events.onmessage = (event) => {
      if (this.channel !== events) return;
      if (event.type === 'response') rpc.receive(event);
      else this.event(event);
    };
    try {
      await invoke('start_pi', {
        cwd,
        runtime: this.runtime,
        profile: this.profile,
        generation,
        resume,
        events,
      });
      await this.snapshot(rpc);
      if (resume && previous) {
        if (this.models.some((m) => m.id === previous.id && m.provider === previous.provider)) {
          if (previous.id !== this.model?.id || previous.provider !== this.model?.provider)
            await this.applyModel(rpc, previous);
          if (previousLevel !== this.level && this.levels.includes(previousLevel)) {
            await rpc.call('set_thinking_level', { level: previousLevel });
            this.level = previousLevel;
          }
        } else {
          // Do not silently route this chat to a fallback after the user removes a provider.
          this.model = undefined;
          this.error = 'Предыдущая модель недоступна. Выберите другую перед отправкой.';
        }
      }
      if (!resume) this.restoreDraft();
      this.ready = true;
      this.recent = [cwd, ...this.recent.filter((path) => path !== cwd)].slice(0, 8);
      localStorage.setItem(recentKey(this.profile), JSON.stringify(this.recent));
    } catch (e) {
      this.error = `Не удалось подключиться к Pi. ${errorText(e)}`;
    } finally {
      this.connecting = false;
    }
  }
  private state(s: State) {
    this.file = basename(s.sessionFile || '');
    this.name = s.sessionName ?? '';
    this.model = s.model ?? undefined;
    this.level = s.thinkingLevel || 'off';
  }
  private async snapshot(rpc: Rpc) {
    const [state, history, catalog, levels, cmd, stats] = await Promise.all([
      rpc.call<State>('get_state'),
      rpc.call<{ messages: Message[] }>('get_messages'),
      rpc.call<{ models: LiveModel[] }>('get_available_models'),
      rpc.call<{ levels: string[] }>('get_available_thinking_levels'),
      rpc.call<{ commands: Command[] }>('get_commands'),
      rpc.call<Stats>('get_session_stats'),
    ]);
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
    await this.list(rpc);
  }
  private async list(rpc: Rpc) {
    const epoch = this.sessionEpoch;
    if (!this.file) {
      this.sessions = [];
      return;
    }
    try {
      const sessions = await invoke<Session[]>('list_sessions');
      if (this.rpc === rpc && epoch === this.sessionEpoch) this.sessions = sessions;
    } catch (e) {
      if (this.rpc === rpc) this.notify(errorText(e));
    }
  }
  private async refresh(rpc: Rpc) {
    const epoch = this.sessionEpoch;
    try {
      const [state, stats] = await Promise.all([
        rpc.call<State>('get_state'),
        rpc.call<Stats>('get_session_stats'),
      ]);
      if (rpc !== this.rpc || this.connecting || this.changing || epoch !== this.sessionEpoch) return;
      this.state(state);
      this.stats = stats;
      await this.list(rpc);
    } catch (e) {
      if (rpc === this.rpc) this.notify(errorText(e));
    }
  }
  async switchChat(file?: string) {
    if (!this.rpc || !this.ready || this.busy || (file && file === this.file)) return;
    // Keep the existing editor and inert history mounted while the same Pi
    // process loads another session. A project/profile change still tears down.
    this.switching = true;
    this.connecting = true;
    this.error = '';
    const rpc = this.rpc;
    try {
      const result = await rpc.call<{ cancelled: boolean }>(
        file ? 'switch_session' : 'new_session',
        file ? { sessionPath: file } : {},
        180000,
      );
      if (result.cancelled) return;
      this.sessionEpoch++;
      this.ready = false;
      this.saveDraft();
      this.queued = [];
      this.draft = '';
      this.attachments = [];
      await this.snapshot(rpc);
      this.restoreDraft();
      this.ready = true;
    } catch (e) {
      if (!this.ready) {
        this.rows = [];
        this.streaming = [];
      }
      this.error = errorText(e);
    } finally {
      this.switching = false;
      this.connecting = false;
    }
  }
  async deleteChat({ file, revision }: Session) {
    const rpc = this.rpc;
    if (!rpc || this.busy || !this.ready) return;
    if (file === this.file) {
      // Let Pi release the session first. Extensions may veto new_session.
      await this.switchChat();
      if (rpc !== this.rpc || !this.ready || this.busy || file === this.file) return;
    }
    this.changing = true;
    this.sessionEpoch++;
    try {
      await invoke('delete_session', { file, revision });
      this.drafts.delete(file);
      this.sessions = this.sessions.filter((s) => s.file !== file);
      this.notify('Чат удалён');
    } catch (e) {
      this.error = errorText(e);
    } finally {
      if (this.rpc === rpc) await this.list(rpc);
      this.changing = false;
    }
  }
  private async applyModel(rpc: Rpc, model: LiveModel) {
    this.model = await rpc.call<LiveModel>('set_model', { provider: model.provider, modelId: model.id });
    this.levels = (await rpc.call<{ levels: string[] }>('get_available_thinking_levels')).levels;
    this.state(await rpc.call<State>('get_state'));
  }
  async select(model: LiveModel | string) {
    if (!this.rpc || this.busy || !this.ready) return;
    this.changing = true;
    this.error = '';
    try {
      if (typeof model === 'string') {
        await this.rpc.call('set_thinking_level', { level: model });
        this.state(await this.rpc.call<State>('get_state'));
      } else await this.applyModel(this.rpc, model);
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
  async submit(behavior: 'steer' | 'followUp' = 'steer') {
    const message = this.draft.trim();
    const files = this.attachments;
    if (
      (!message && !files.length) ||
      !this.ready ||
      !this.rpc ||
      this.sending ||
      this.attaching ||
      this.changing ||
      this.connecting
    )
      return;
    if (
      !this.routable &&
      !this.commands.some((c) => c.source === 'extension' && message.split(/\s/, 1)[0] === `/${c.name}`)
    ) {
      this.error = 'Выберите доступную модель перед отправкой.';
      return;
    }
    this.sending = true;
    this.error = '';
    this.draft = '';
    this.attachments = [];
    try {
      const response = await this.rpc.call<{ disposition: string }>(
        'prompt',
        {
          ...promptContent(message, files, this.imagesAllowed),
          ...(this.running ? { streamingBehavior: behavior } : {}),
        },
        300000,
      );
      if (response.disposition === 'handled') void this.refresh(this.rpc);
    } catch (e) {
      this.error = errorText(e);
      this.attachments = files;
      this.draft = [message, this.draft].filter(Boolean).join('\n');
    } finally {
      this.sending = false;
    }
  }
  async abort() {
    if (!this.rpc || !this.running) return;
    try {
      const pending = await this.rpc.call<{ steering: string[]; followUp: string[] }>('clear_queue');
      const drafts = queuedPrompts(pending.steering, pending.followUp);
      this.draft = [...drafts, this.draft].filter(Boolean).join('\n');
      await this.rpc.call('abort');
    } catch (e) {
      this.error = errorText(e);
    }
  }
  async answer(id: string, fields: Record<string, unknown>) {
    this.dialogs = this.dialogs.filter((q) => q.id !== id);
    try {
      await this.rpc?.reply(id, fields);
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
  private event(e: Wire) {
    switch (e.type) {
      case 'disconnected':
        this.rpc?.close();
        this.ready = false;
        this.running = false;
        this.dialogs = [];
        this.error = 'Процесс Pi завершился. Проверьте конфигурацию и подключитесь снова.';
        break;
      case 'agent_start':
        this.running = true;
        this.phase = 'Pi работает';
        break;
      case 'agent_settled':
        this.running = false;
        this.phase = '';
        void this.refresh(this.rpc!);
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
      case 'message_update':
        const delta = e.assistantMessageEvent as Delta;
        this.transcript.delta(delta, e.usage as Usage | undefined);
        // Flush paragraph boundaries immediately; batch tokens even during continuous output.
        if (delta.type.endsWith('_end') || delta.delta?.includes('\n\n')) this.updateStream();
        else if (!this.streamTimer) this.streamTimer = window.setTimeout(() => this.updateStream(), 120);
        break;
      case 'message_end':
        this.transcript.message(e.message as Message);
        this.updateStream();
        this.rows = this.transcript.rows.slice();
        break;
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
        this.notify(String(e.error));
        break;
    }
  }
}

export const ws = new Workspace();
