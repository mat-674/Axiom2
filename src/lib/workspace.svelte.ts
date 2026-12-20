import { invoke, isTauri } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { stopTerminals } from './terminal.svelte.ts';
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

class Workspace {
  profile = $state<Profile>(localStorage.getItem('piProfile') === 'shared' ? 'shared' : 'axiom');
  profileName = $derived(this.profile === 'shared' ? 'Общий с терминалом' : 'Профиль Axiom2');
  recent = $state.raw<string[]>(recentFolders(this.profile));
  runtime = $state<Runtime>('bundled');
  runtimes = $state<Runtimes>({ system: false, bundled: false });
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
  busy = $derived(this.changing || this.projects.some((p) => p.busy));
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
  providerName(id: string) {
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
      await this.active?.start();
    } catch (e) {
      this.error = errorText(e);
    } finally {
      this.changing = false;
    }
  }
  async chooseFolder() {
    if (this.changing) return;
    try {
      const folder = await open({ directory: true, multiple: false, title: 'Открыть проект в Axiom2' });
      if (folder) await this.connect(folder);
    } catch (e) {
      this.error = errorText(e);
    }
  }
  connect(cwd: string) {
    if (this.changing || !cwd) return;
    let project = this.projects.find((p) => p.cwd === cwd);
    if (!project) {
      project = new Project(this, cwd);
      this.projects = [...this.projects, project];
      this.recent = [cwd, ...this.recent.filter((path) => path !== cwd)];
      localStorage.setItem(recentKey(this.profile), JSON.stringify(this.recent));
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
      : project.chats.find((c) => c.blank && !c.hasDraft);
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
