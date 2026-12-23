import { invoke, isTauri } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { panel, resetTerminal, stopTerminals } from './terminal.svelte.ts';
import { Chat } from './chat.svelte.ts';
import {
  errorText,
  type Provider,
  type Profile,
  type Runtime,
  type Runtimes,
  type Session,
} from './types.ts';

const recentKey = (profile: Profile) => (profile === 'shared' ? 'recent' : 'recent:axiom');
function recentFolders(profile: Profile): string[] {
  try {
    const paths: unknown[] = JSON.parse(localStorage.getItem(recentKey(profile)) || '[]');
    return [...new Set(paths.filter((s): s is string => typeof s === 'string' && !!s))];
  } catch {
    return [];
  }
}

export type Entry = { chat?: Chat; session?: Session; title: string; key: string };
const pageSize = 250;

export class Project {
  readonly workspace: Workspace;
  readonly id = crypto.randomUUID();
  readonly cwd: string;
  expanded = $state(false);
  selected = $state.raw<Chat>();
  chats = $state.raw<Chat[]>([]);
  sessions = $state.raw<Session[]>([]);
  removing = $state('');
  busy = $derived(!!this.removing || this.chats.some((c) => c.busy));
  hasDraft = $derived(this.chats.some((c) => c.hasDraft));
  indicator = $derived.by(() => {
    const states = this.chats.map((c) => c.indicator);
    return (
      states.find((s) => s === 'waiting') ||
      states.find((s) => s === 'error') ||
      states.find((s) => s === 'running') ||
      states.find(Boolean)
    );
  });
  more = $state(false);
  private limit = pageSize;
  private revision = 0;

  constructor(workspace: Workspace, cwd: string) {
    this.workspace = workspace;
    this.cwd = cwd;
  }
  // Overlay live chats (including those Pi hasn't written yet) on the disk index.
  // A chat keeps the same UI key before and after its first message is persisted.
  entries = $derived.by(() => {
    const live = new Map(this.chats.filter((c) => c.file).map((c) => [c.file, c]));
    const saved: Entry[] = this.sessions.map((session) => {
      const chat = live.get(session.file);
      live.delete(session.file);
      return { session, chat, key: chat?.id ?? session.file, title: chat?.title || session.title };
    });
    const extra: Entry[] = [];
    for (const chat of this.chats) {
      if (chat.file && !live.has(chat.file)) continue;
      if (chat.blank && !chat.hasDraft) continue;
      const title = chat.blank ? 'Черновик' : chat.title;
      extra.push({ chat, session: chat.saved, key: chat.id, title });
    }
    return [...extra, ...saved];
  });
  async list(more = false) {
    const revision = ++this.revision;
    if (more) this.limit += pageSize;
    try {
      const sessions = await invoke<Session[]>('list_sessions', {
        cwd: this.cwd,
        profile: this.workspace.profile,
        limit: this.limit,
      });
      if (revision !== this.revision) return;
      this.more = sessions.length > this.limit;
      this.sessions = sessions.slice(0, this.limit);
      const byFile = new Map(this.sessions.map((s) => [s.file, s]));
      for (const chat of this.chats) {
        const session = byFile.get(chat.file);
        if (session) chat.saved = session;
      }
    } catch (e) {
      if (revision === this.revision && this.workspace.project === this) this.workspace.notify(errorText(e));
    }
  }
  add(session?: Session) {
    const chat = new Chat(this, session, this.selected);
    this.chats = [chat, ...this.chats];
    return chat;
  }
  forget(chat: Chat) {
    this.chats = this.chats.filter((c) => c !== chat);
    if (this.selected === chat) this.selected = this.chats[0];
  }
  async close() {
    this.revision++;
    await Promise.all(this.chats.map((c) => c.close()));
  }
}

async function readRuntime() {
  let timer: number | undefined;
  try {
    return await Promise.race([
      invoke<Runtimes>('runtimes'),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(Error('Axiom2 не отвечает. Перезапустите приложение.')), 15000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class Workspace {
  profile = $state<Profile>(localStorage.getItem('piProfile') === 'shared' ? 'shared' : 'axiom');
  profileName = $derived(this.profile === 'shared' ? 'Общий с терминалом' : 'Профиль Axiom2');
  recent = $state.raw<string[]>(recentFolders(this.profile));
  runtime = $state<Runtime>('bundled');
  runtimes = $state<Runtimes>({ system: false, bundled: false });
  local = $state(true);
  devicesOpen = $state(false);
  projectPicker = $state(false);
  setLocal(enabled: boolean) {
    this.local = enabled;
    localStorage.setItem('local-pi', String(enabled));
  }
  providers = $state.raw<Provider[]>([]);
  projects = $state.raw<Project[]>([]);
  active = $state.raw<Chat>();
  project = $derived(this.active?.project);
  cwd = $derived(this.project?.cwd ?? '');
  ready = $derived(this.active?.ready ?? false);
  connecting = $derived(this.active?.connecting ?? false);
  models = $derived(this.active?.models ?? []);
  commands = $derived(this.active?.commands ?? []);
  hasDraft = $derived(this.projects.some((p) => p.hasDraft));
  // Only profile-wide operations (plugins, credentials, engine updates) need
  // every worker to be idle. Navigation does not depend on this flag.
  changing = $state(false);
  packageTask = $state('');
  packagesChanged = $state(false);
  proxyRevision = $state(0);
  addedProvider = $state('');
  busy = $derived(this.changing || !!this.packageTask || this.projects.some((p) => p.busy));
  indexing = $state('');
  toast = $state('');
  private toastTimer?: ReturnType<typeof setTimeout>;
  private problem = $state('');
  get error() {
    return this.problem || this.active?.error || '';
  }
  set error(value: string) {
    if (!value && !this.problem && this.active) this.active.error = '';
    this.problem = value;
  }
  get draft() {
    return this.active?.draft ?? '';
  }
  set draft(text: string) {
    if (this.active) this.active.draft = text;
  }
  notify(text: string) {
    this.toast = text;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (this.toast = ''), 4500);
  }
  vmProblem = $state('');
  vmPending = $state(false);
  private vmTimer = 0;
  private vmRevision = 0;
  private hiddenProjects = new Set<string>(this.hiddenFolders());
  private hiddenFolders(): string[] {
    try {
      const paths = JSON.parse(localStorage.getItem('hidden:alpine') || '[]');
      return Array.isArray(paths) ? paths.filter((s) => typeof s === 'string') : [];
    } catch { return []; }
  }
  private async updateVM() {
    const revision = ++this.vmRevision;
    clearTimeout(this.vmTimer);
    try {
      const runtime = await readRuntime();
      if (revision !== this.vmRevision) return;
      const wasLocal = this.local;
      if (JSON.stringify(this.runtimes) !== JSON.stringify(runtime)) this.runtimes = runtime;
      this.local = runtime.bundled;
      this.vmProblem = '';
      if (wasLocal && !this.local) {
        resetTerminal();
        this.packagesChanged = false;
        if (runtime.status && !runtime.starting) this.notify(runtime.status);
      }
      if (this.local) {
        const paths = await invoke<string[]>('vm_projects');
        if (revision !== this.vmRevision) return;
        const known = new Set(this.recent);
        const found = new Set([...paths, ...this.projects.map((p) => p.cwd)]);
        const next = [
          ...this.recent.filter((x) => found.has(x)),
          ...paths.filter((x) => !known.has(x) && !this.hiddenProjects.has(x)),
        ];
        if (next.length !== this.recent.length || next.some((p, i) => this.recent[i] !== p)) this.recent = next;
      }
    } catch (e) {
      if (revision === this.vmRevision) this.vmProblem = errorText(e);
    } finally {
      if (revision === this.vmRevision && !document.hidden && (this.runtimes.starting || this.local || this.vmProblem))
        this.vmTimer = window.setTimeout(() => this.updateVM(), this.runtimes.starting && !this.vmProblem ? 500 : 6000);
    }
  }
  async controlVM(op: 'start' | 'stop' | 'remove' | 'reinstall') {
    if (this.vmPending) return;
    this.vmPending = true;
    this.vmProblem = '';
    this.vmRevision++;
    clearTimeout(this.vmTimer);
    try {
      if (op === 'stop' && this.local) {
        if (this.busy || this.hasDraft || panel.count)
          throw Error('Завершите задачи, сохраните черновики и закройте терминалы.');
        this.changing = true;
        try {
          await Promise.all(this.projects.map((p) => p.close()));
          await invoke('vm_stop');
          this.active = undefined;
          this.projects = [];
        } finally {
          this.changing = false;
        }
      } else {
        if (op === 'remove' || op === 'reinstall') await invoke('vm_remove');
        if (op !== 'remove') await invoke(op === 'stop' ? 'vm_stop' : 'vm_start');
      }
    } finally {
      await this.updateVM();
      this.vmPending = false;
    }
  }
  async init() {
    if (!isTauri()) {
      this.error = 'Откройте десктопную версию Axiom2 для работы с Pi.';
      return;
    }
    try {
      await this.readRuntimes();
      const available = this.runtimes.bundled || this.runtimes.system;
      this.local = this.runtimes.android ? this.runtimes.bundled :
        available && (this.runtimes.client
          ? localStorage.getItem('local-pi') === 'true'
          : localStorage.getItem('local-pi') !== 'false');
      if (this.runtimes.android) {
        this.profile = 'axiom';
        this.recent = recentFolders('axiom');
        if (this.local || this.runtimes.starting) void this.updateVM();
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden && !this.vmPending) void this.updateVM();
        });
      }
      this.runtime =
        this.runtimes.system && (!this.runtimes.bundled || localStorage.getItem('runtime') === 'system')
          ? 'system'
          : 'bundled';
      if (this.runtimes.android) void this.readProviders().catch((e) => (this.error = errorText(e)));
      else await this.readProviders();
    } catch (e) {
      this.error = errorText(e);
    }
  }
  async readRuntimes() {
    this.runtimes = await readRuntime();
  }
  async readProviders() {
    const profile = this.profile;
    const providers = await invoke<Provider[]>('providers', { profile });
    if (profile === this.profile) this.providers = providers;
  }
  providerName(id: string) {
    if (id === 'axiom-cliproxy') return 'CLIProxyAPI';
    return this.providers.find((p) => p.id === id)?.name ?? id;
  }
  async useProfile(profile: Profile) {
    if (this.busy || this.profile === profile) return;
    this.changing = true;
    try {
      await stopTerminals();
      await Promise.all(this.projects.map((p) => p.close()));
      await invoke('stop_all_pi');
      this.active = undefined;
      this.projects = [];
      this.problem = this.toast = '';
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
  async useRuntime(runtime: Runtime) {
    if (this.busy) return;
    this.runtime = runtime;
    localStorage.setItem('runtime', runtime);
    await this.reload();
  }
  async reload() {
    if (this.busy) return;
    this.changing = true;
    try {
      // Invalidate all old catalogs. Background chats reconnect lazily, using
      // their own file, draft, model and reasoning level, never the active one's.
      await Promise.all(this.projects.map((p) => p.close()));
      this.packagesChanged = false;
      const reconnect = this.active?.start();
      // Cold starts take seconds under TCG. Chat owns its handshake and can
      // be cancelled; don't hold the workspace or Settings hostage until then.
      if (!this.runtimes.android) await reconnect;
    } catch (e) {
      this.error = errorText(e);
    } finally {
      this.changing = false;
    }
  }
  async chooseFolder() {
    if (this.changing) return;
    if (!this.local) {
      this.devicesOpen = true;
      return;
    }
    if (this.runtimes.android) {
      this.projectPicker = true;
      return;
    }
    try {
      const folder = await open({ directory: true, multiple: false, title: 'Открыть проект в Axiom2' });
      if (folder) await this.connect(folder);
    } catch (e) {
      this.error = errorText(e);
    }
  }
  rememberProject(cwd: string) {
    if (this.runtimes.android && this.hiddenProjects.delete(cwd))
      localStorage.setItem('hidden:alpine', JSON.stringify([...this.hiddenProjects]));
    const next = [cwd, ...this.recent.filter((path) => path !== cwd)];
    localStorage.setItem(recentKey(this.profile), JSON.stringify(next));
    this.recent = next;
  }
  connect(cwd: string) {
    if (!this.local) {
      this.devicesOpen = true;
      return;
    }
    if (this.changing || !cwd) return;
    let project = this.projects.find((p) => p.cwd === cwd);
    if (!project) {
      project = new Project(this, cwd);
      this.projects = [...this.projects, project];
      this.rememberProject(cwd);
      // Android owns the history directory. Populate the sidebar without
      // waiting for an empty Pi worker to finish its cold start in Linux.
      if (this.runtimes.android) void project.list();
    }
    return this.activate(project.selected ?? project.add());
  }
  private activate(chat: Chat) {
    if (this.changing) return;
    if (this.active !== chat) {
      const previous = this.active;
      this.active = chat;
      previous?.blur();
      this.problem = this.toast = '';
    }
    chat.project.selected = chat;
    chat.project.expanded = true;
    return chat.focus();
  }
  switchChat(project: Project, entry?: Entry) {
    if (this.changing || (!entry?.chat && entry?.session && project.removing === entry.session.file)) return;
    const existing = entry
      ? (entry.chat ?? project.chats.find((c) => c.file === entry.session?.file))
      : project.chats.find((c) => (c.blank || (c.mobileStart && !c.saved && !c.file)) && !c.hasDraft);
    return this.activate(existing ?? project.add(entry?.session));
  }
  async removeProject(path: string) {
    const project = this.projects.find((p) => p.cwd === path);
    if (!path || this.changing || project?.busy || this.indexing === path) return;
    this.changing = true;
    try {
      if (project) {
        await project.close();
        this.projects = this.projects.filter((p) => p !== project);
        if (this.project === project) {
          this.active = undefined;
          this.problem = '';
          const next = this.projects.find((p) => p.selected)?.selected;
          if (next) {
            this.active = next;
            next.project.expanded = true;
            void next.focus();
          }
        }
      }
      if (this.runtimes.android) {
        this.hiddenProjects.add(path);
        localStorage.setItem('hidden:alpine', JSON.stringify([...this.hiddenProjects]));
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
  async deleteChat(project: Project, entry: Entry) {
    if (this.changing || project.removing || entry.chat?.busy) return;
    const { chat, session } = entry;
    if (!session) {
      if (!chat?.blank) return;
      chat.draft = '';
      chat.attachments = [];
      if (this.active !== chat) {
        project.forget(chat);
        await chat.close();
      }
      return;
    }
    project.removing = session.file;
    try {
      if (chat && !(await chat.releaseForDelete())) return;
      await invoke('delete_session', {
        cwd: project.cwd,
        profile: this.profile,
        file: session.file,
        revision: session.revision,
      });
      project.sessions = project.sessions.filter((s) => s.file !== session.file);
      if (chat) {
        project.forget(chat);
        if (this.active === chat) await this.switchChat(project);
      }
      this.notify('Чат удалён');
    } catch (e) {
      if (chat && this.active === chat && !chat.ready) await chat.start();
      this.error = errorText(e);
    } finally {
      project.removing = '';
      await project.list();
    }
  }
}

export const ws = new Workspace();
