import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import { Chat } from './chat.svelte.ts';
import { RejectedCommand } from './rpc.ts';
import { ws, Project } from './workspace.svelte.ts';
import { basename, errorText } from './types.ts';
import {
  Commands,
  WatchMenu,
  answerFields,
  chatView,
  validView,
  type Packet,
  type Action,
  type Command,
  type Directory,
} from './device-protocol.ts';
import { panel } from './terminal.svelte.ts';
import { library } from './device-library.svelte.ts';
import { historyCache, pruneHistory } from './device-cache.ts';
import { eventStream, type Fragment } from './event-stream.ts';
import { uploadFiles, Uploads } from './device-attachments.ts';
import { SyncReader, SyncSource, validDirectory, validManifest } from './device-sync.ts';

export type Settings = {
  enabled: boolean;
  name: string;
  mesh: boolean;
  direct: boolean;
  transit: 'off' | 'always' | 'charging';
  peers: string;
};
export type Peer = {
  key: string;
  name: string;
  access: number;
  library?: boolean;
  folders?: boolean;
  remote: number;
  via: '' | 'LAN' | 'Mesh' | 'Direct';
  ms?: number;
  quiet?: boolean;
  projectSync?: boolean;
};
export type Transfer = {
  id: string;
  key: string;
  receive: boolean;
  history: boolean;
  status: string;
  size: number;
  offset: number;
  name: string;
  path: string;
  project?: string;
  profile?: string;
  stale?: boolean;
  sync?: boolean;
  failed?: boolean;
  updated?: number;
  preview?: { added: number; changed: number; kept: number; conflicts: number; sample: string[]; destination: string };
};
export const needsReview = (t: Transfer) => !t.failed && t.receive && (t.status === 'Принять копию?' || t.status === 'Проверьте изменения');
export const finished = (t: Transfer) => !!t.failed || t.status === 'Готово';
export const transferProgress = (t: Transfer) => t.size > 0 ? Math.min(100, Math.floor(100 * t.offset / t.size)) : 0;
export const transferLabel = (t: Transfer) => {
  if (t.status === 'Принять копию?') return t.sync ? 'Запрос синхронизации' : 'Входящий проект';
  if (t.status !== 'Готово') return t.status;
  if (t.sync) return t.updated ? `Обновлено файлов: ${t.updated}` : 'Нет изменений';
  return t.receive ? 'Копия получена' : 'Копия доставлена';
};
type State = {
  kind: 'state';
  key: string;
  settings: Settings;
  devices: Peer[];
  pending: Pick<Peer, 'name' | 'key'>[];
  peers: number;
  transit: boolean;
  addresses: string[];
};
type Event =
  | State
  | { kind: 'message'; key: string; access: number; body: Packet }
  | ({ kind: 'transfer' } & Transfer)
  | { kind: 'reply'; id: string; result?: unknown; error?: string }
  | { kind: 'warning'; message: string }
  | { kind: 'closed' };
type Request = { resolve: (value: unknown) => void; reject: (reason: Error) => void };
type Subscription = {
  cursor: string;
  chat: string;
  seq: number;
  last: string;
  until: number;
  sent: number;
  chunks: boolean;
  menu?: WatchMenu;
  source?: SyncSource;
  publishing?: boolean;
  suspended?: boolean;
  profile?: string;
};
type ViewPacket = Extract<Packet, { kind: 'view' }>;
const actions = new Commands();
const uploads = new Uploads();
const live = (key: string) => devices.state?.devices.find((p) => p.key === key);
function hostChat(id: string) {
  return ws.projects.flatMap((p) => p.chats).find((c) => c.id === id);
}
// Compatibility for a peer that did not negotiate chunks, or hasn't been
// explicitly granted the library. It cannot select an unopened project.
function legacyDirectory(control: boolean): Directory {
  if (!ws.local) return [];
  return ws.projects.slice(0, 30).map((p) => ({
    id: p.id,
    name: basename(p.cwd),
    chats: [
      ...p.chats
        .filter((c) => control || c.ready || c.connecting)
        .map((c) => ({ id: c.id, title: c.title.slice(0, 100), indicator: c.indicator })),
      ...(control
        ? p.sessions
            .filter((s) => !p.chats.some((c) => c.file === s.file))
            .slice(0, 60)
            .map((s) => ({ file: s.file, title: s.title.slice(0, 100) }))
        : []),
    ],
  }));
}
async function execute(key: string, cmd: Command) {
  const access = live(key)?.access ?? 0;
  if (!ws.local || !access || ws.changing) throw Error('Нет доступа к локальному Pi');
  if (cmd.op === 'folder') {
    const profile = ws.profile;
    const allowed = () => {
      const peer = live(key);
      return (
        peer?.via &&
        peer.access === 2 &&
        peer.library &&
        peer.folders &&
        ws.local &&
        ws.profile === profile &&
        !ws.changing
      );
    };
    if (!allowed() || typeof cmd.path !== 'string' || !cmd.path.trim() || cmd.path.length > 4096)
      throw Error('Нет доступа к добавлению папок');
    const android = ws.runtimes.android;
    const cwd = android
      ? '/work/projects/' + cmd.path.trim()
      : await invoke<string>('check_project_folder', { path: cmd.path.trim() });
    if (android && !(await invoke<string[]>('vm_projects')).includes(cwd))
      throw Error('Нет такой папки в Alpine');
    if (!allowed()) throw Error('Профиль или разрешения изменились');
    const previous = ws.recent.find((p) =>
      android ? p === cwd : p.replaceAll('/', '\\').toLowerCase() === cwd.toLowerCase(),
    );
    ws.rememberProject(previous ?? cwd);
    library.refresh(true);
    // Adding a project is not a request to execute it. Return its opaque ID
    // and let the user choose a saved session, or explicitly create a chat.
    return library.list[0]?.id;
  }
  const folder = access === 2 && live(key)?.library ? library.resolve(cmd.project) : undefined;
  const p = folder?.project ?? ws.projects.find((p) => p.id === cmd.project);
  if (!p) throw Error('Проект закрыт');
  let c = cmd.op === 'new' ? undefined : p.chats.find((c) => c.id === cmd.chat);
  if (cmd.op === 'open' || cmd.op === 'new') {
    // Merely viewing must never launch Pi or trigger project extensions.
    if (access < 2) {
      if (cmd.op === 'open' && c && (c.ready || c.connecting)) return c.id;
      throw Error('Для запуска Pi нужно управление');
    }
    if (p.removing) throw Error('Дождитесь удаления чата');
    if (cmd.op === 'open' && !c && cmd.file) c = p.chats.find((c) => c.file === cmd.file);
    // A previous visit is not a permanent reservation of a process slot.
    if (
      !c?.ready &&
      !c?.connecting &&
      p.chats.filter((x) => x !== c && (x.ready || x.connecting || !x.saved)).length >= 30
    )
      throw Error('Слишком много одновременно открытых чатов');
    if (cmd.op === 'new') c = p.add();
    else if (!c && cmd.file) {
      const saved = (folder?.entries ?? p.sessions).find((s) => s.file === cmd.file);
      if (!saved) throw Error('Нет такой сессии');
      c = p.add(saved);
    }
    if (!c) throw Error('Чат закрыт');
    // Register the selected worker without activating it in the local UI.
    if (!ws.projects.includes(p)) ws.projects = [...ws.projects, p];
    if (!c.ready && !c.connecting) void c.start();
    return c.id;
  }
  if (!c?.ready || access < 2) throw Error('Управление недоступно');
  switch (cmd.op) {
    case 'attach':
      uploads.add(key, c.id, cmd);
      break;
    case 'edit':
    case 'retry':
      if (!Number.isSafeInteger(cmd.timestamp) || (cmd.op === 'edit' && (typeof cmd.text !== 'string' || cmd.text.length > 64000)))
        throw Error('Некорректное действие с историей');
      await c.historyAction(cmd);
      break;
    case 'prompt': {
      if (typeof cmd.text !== 'string' || (!cmd.text.trim() && !cmd.upload) || cmd.text.length > 64000)
        throw Error('Нужен текст до 64 000 символов или вложение');
      const files = cmd.upload ? await uploads.take(key, c.id, cmd.upload, c.imagesAllowed) : [];
      if (live(key)?.access !== 2 || !ws.local || hostChat(c.id) !== c) throw Error('Управление недоступно');
      await c.deliver(cmd.text, cmd.mode === 'followUp' ? 'followUp' : 'steer', false, files);
      break;
    }
    case 'abort':
      if (!c.running) throw Error('Pi сейчас не работает');
      await c.abort();
      break;
    case 'select': {
      const m = c.models.find((m) => m.id === cmd.model && m.provider === cmd.provider);
      if (!m || c.busy) throw Error('Модель недоступна');
      await c.select(m);
      break;
    }
    case 'level':
      if (c.busy || !c.levels.includes(cmd.level)) throw Error('Недоступный уровень');
      await c.select(cmd.level);
      break;
    case 'answer': {
      const q = c.dialogs.find((q) => q.id === cmd.question);
      if (!q) throw Error('Запрос уже закрыт');
      await c.answer(q.id, answerFields(q.method, q.options, cmd.fields));
      break;
    }
    default:
      throw Error('Неизвестная команда');
  }
  return c.id;
}

function readCopies(): Record<string, string> {
  try {
    const data = JSON.parse(localStorage.getItem('link:copies') || '{}');
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Storage is optional. Losing a binding just requires a new copy. */ }
  return {};
}

class Devices {
  state = $state.raw<State>();
  issue = $state('');
  transfers = $state.raw<Transfer[]>([]);
  attention = $derived(!!this.state?.pending.length || this.transfers.some(needsReview));
  private copies = $state.raw<Record<string, string>>(readCopies());
  private copyKey(path: string, key: string, profile: string = ws.profile) {
    return JSON.stringify([this.state?.key, profile, path, key]);
  }
  copyId(path: string, key: string) {
    const id = this.copies[this.copyKey(path, key)];
    return id && /^[a-f0-9]{64}$/.test(id) ? id : '';
  }
  async offer(path: string, key: string, history: boolean, sync = false) {
    const peer = live(key);
    const project = ws.projects.find((p) => p.cwd === path);
    if (!ws.local || !project?.chats.some((c) => c.ready)) throw Error('Сначала откройте проект');
    if (ws.changing || project.busy || ws.indexing === path) throw Error('Дождитесь завершения работы в проекте');
    if (peer?.via !== 'LAN' || peer.quiet) throw Error('Подключите оба устройства к одной локальной сети');
    if (this.transfers.some((t) => t.project === path && t.key === key && !finished(t)))
      throw Error('Передача на это устройство уже идёт');
    const code = sync ? this.copyId(path, key) : '';
    if (sync && (!code || !peer.projectSync)) throw Error('Сначала передайте копию с актуальной версией Axiom2');
    return this.command<string>('offer', { path, key, profile: ws.profile, history: history && !sync, code });
  }
  async dismiss(t: Transfer) {
    if (t.receive && !t.sync && t.status === 'Готово') await invoke('dismiss_copy', { path: t.path });
    if (!finished(t)) await this.command('cancelTransfer', { key: t.key, code: t.id });
    this.transfers = this.transfers.filter((v) => v.id !== t.id);
  }
  selected = $state('');
  device = $derived(this.state?.devices.find((p) => p.key === this.selected));
  chat = $state.raw<Chat>();
  list = $state.raw<Directory>([]);
  project = $derived(this.list.find((p) => p.chats.some((c) => c.id === this.chatId)));
  chatId = $state('');
  lastChatId = $state('');
  waiting = $state(false);
  selecting = $state(false);
  recovering = $state(false);
  private lastGrant = $state(0);
  // Retain layout only; authorizing a command always requires a live grant.
  grant = $derived(this.device?.via ? this.device.remote : this.lastGrant);
  available = $derived(!!this.device?.via && !!this.device.remote && !this.recovering && !this.selecting);
  indexing = $state(false);
  limited = $state(false);
  folders = $state<ViewPacket['folders']>();
  problem = $state('');
  private lastRefresh = 0;
  private awaited = 0;
  private reader?: SyncReader;
  private snapshot?: ViewPacket;
  private cachePeers = '-';
  private catalog = new Map<string, string>();
  private cursor = '';
  private sequence = 0;
  private epoch = 0;
  private pending = new Map<string, Request>();
  private requests = new Map<
    string,
    { key: string; control: boolean; resolve: (id?: string) => void; reject: (e: Error) => void }
  >();
  private opening = 0;
  private watches = new Map<string, Subscription>();
  private drafts = new Map<string, Chat>();
  private lastWatch = 0;
  private linkDeadline = 0;
  private timer = 0;
  private lastPower?: boolean;
  private battery?: { charging: boolean };
  async start() {
    if (!isTauri()) return;
    const epoch = ++this.epoch;
    this.issue = '';
    this.state = undefined;
    this.interruptTransfers();
    this.lastPower = undefined;
    clearTimeout(this.linkDeadline);
    this.linkDeadline = window.setTimeout(() => {
      if (epoch === this.epoch && !this.state && !this.issue)
        this.issue = 'Axiom Link не отвечает. Перезапустите связь или работайте с локальным Pi.';
    }, 15000);
    const events = new Channel<Event | Fragment>();
    events.onmessage = eventStream<Event>(
      (e) => {
        if (this.epoch === epoch) this.event(e);
      },
      () => {
        if (this.epoch === epoch && this.selected) this.refresh();
      },
    );
    try {
      await invoke('start_link', { events });
    } catch (e) {
      if (epoch !== this.epoch) return;
      clearTimeout(this.linkDeadline);
      this.issue = errorText(e);
    }
    if (!this.timer) {
      this.timer = window.setInterval(() => this.tick(), 400);
      const resume = () => {
        if (document.hidden || !this.selected) return;
        if (this.device?.via) this.watch();
        else this.reconnect();
      };
      document.addEventListener('visibilitychange', resume);
      window.addEventListener('online', resume);
      const nav = navigator as Navigator & { getBattery?: () => Promise<{ charging: boolean }> };
      void nav
        .getBattery?.()
        .then((b) => (this.battery = b))
        .catch(() => {});
    }
  }
  async command<T = void>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const timer = setTimeout(() => {
        done();
        reject(Error('Axiom Link не отвечает'));
      }, 15000);
      this.pending.set(id, {
        resolve: (value) => {
          done();
          resolve(value as T);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      });
      void invoke('link_command', { request: { ...args, id, op } }).catch((e) => {
        done();
        reject(e);
      });
    });
  }
  private send(key: string, body: Packet) {
    return this.command('send', { key, body });
  }
  private interruptTransfers() {
    if (!this.transfers.some((t) => !finished(t))) return;
    this.transfers = this.transfers.map((t) => finished(t) ? t : {
      ...t, failed: true, preview: undefined, status: 'Связь остановлена. Повторите отправку',
    });
  }
  private event(e: Event) {
    switch (e.kind) {
      case 'reply': {
        const p = this.pending.get(e.id);
        if (e.error) p?.reject(Error(e.error));
        else p?.resolve(e.result);
        break;
      }
      case 'closed':
        this.issue ||= 'Axiom Link остановлен';
        this.interruptTransfers();
        this.state = undefined;
        this.local();
        this.watches.clear();
        uploads.prune(() => false);
        for (const p of this.pending.values()) p.reject(Error(this.issue));
        break;
      case 'warning':
        this.issue = e.message;
        break;
      case 'transfer': {
        const previous = this.transfers.find((t) => t.id === e.id);
        if (!previous) this.transfers = [e, ...this.transfers].slice(0, 48);
        else this.transfers = this.transfers.map((t) => t.id === e.id ? e : t);
        // Only a receipt from the original authenticated peer establishes a
        // sync target. Never guess by project name or a remote filesystem path.
        if (!e.receive && e.project && (e.stale || (!e.sync && e.status === 'Готово' && live(e.key)?.projectSync))) {
          // The user can switch profiles while the recipient is reviewing a copy.
          const key = this.copyKey(e.project, e.key, e.profile);
          const copies = { ...this.copies };
          if (e.stale) delete copies[key];
          else copies[key] = e.id;
          this.copies = copies;
          try { localStorage.setItem('link:copies', JSON.stringify(this.copies)); } catch { /* memory only */ }
        }
        if (this.state && previous?.status !== e.status && (needsReview(e) || previous && finished(e))) {
          const peer = live(e.key)?.name ?? e.key.slice(0, 8);
          ws.notify(`${e.name} ${e.receive ? '←' : '→'} ${peer} · ${transferLabel(e)}`);
        }
        break;
      }
      case 'state': {
        clearTimeout(this.linkDeadline);
        if (this.issue.startsWith('Axiom Link не отвечает.')) this.issue = '';
        const current = this.device;
        const allowed = e.devices
          .filter((p) => !p.via || p.remote >= 2)
          .map((p) => e.key + ':' + p.key)
          .sort();
        const keep = allowed.join(',');
        if (this.cachePeers !== keep) {
          this.cachePeers = keep;
          pruneHistory(new Set(allowed));
        }
        this.state = e;
        if (this.selected && !this.device) this.local();
        uploads.prune((key) => live(key)?.access === 2);
        for (const id of this.drafts.keys()) if (!live(id.slice(0, 64))) this.drafts.delete(id);
        for (const req of this.requests.values()) {
          const peer = live(req.key);
          if (!peer || (peer.via && peer.remote < (req.control ? 2 : 1))) req.reject(Error('Доступ отозван'));
        }
        const next = this.device;
        if (current && next && (current.via !== next.via || current.remote !== next.remote)) {
          // A disconnected route advertises remote=0. Only an authenticated
          // route can report a grant change, and revocation is never debounced.
          if (next.via && next.remote !== this.lastGrant) {
            this.lastGrant = next.remote;
            this.lastChatId = '';
            this.catalog.clear();
            this.folders = undefined;
            this.list = [];
            this.recovering = false;
            if (!next.remote) {
              this.opening++;
              this.selecting = this.waiting = false;
              this.leave();
            } else {
              if (next.remote < 2 && this.chat) {
                this.chat.remoteControl = false;
                this.chat.dialogs = [];
                this.chat.models = [];
                this.chat.commands = [];
                this.chat.rows = [];
                this.chat.streaming = [];
                this.chat.queued = [];
              }
              this.watch(true);
            }
          } else if (!next.via || next.remote) {
            // Invalidate the old cursor immediately, but retain the verified
            // pages and scroll anchor through a route switch or a short outage.
            this.recovering = true;
            this.reader?.suspend();
            this.snapshot = undefined;
            this.cursor = crypto.randomUUID();
            this.sequence = 0;
            this.waiting = !!next.via;
            this.awaited = next.via ? Date.now() : 0;
            if (next.via) this.watch();
          } else this.recovering = false;
        }
        if (this.transfers.some((t) => !finished(t) && !live(t.key)))
          this.transfers = this.transfers.filter((t) => finished(t) || live(t.key));
        for (const [key, sub] of this.watches) {
          const peer = live(key);
          if (!peer?.access) this.watches.delete(key);
          else {
            if (!peer.via) sub.suspended = true;
            if (!peer.via || !peer.library || peer.access !== 2) {
              sub.source = undefined;
              sub.menu = undefined;
            }
          }
        }
        if (e.pending.length && !ws.devicesOpen) ws.notify('Запрос на сопряжение · откройте Устройства');
        break;
      }
      case 'message': {
        const peer = live(e.key);
        if (!peer?.via || !e.body || typeof e.body !== 'object') return;
        const b = e.body;
        if (
          b.kind === 'watch' &&
          e.access > 0 &&
          peer.access > 0 &&
          typeof b.cursor === 'string' &&
          b.cursor.length <= 40 &&
          typeof b.chat === 'string' &&
          b.chat.length <= 40
        ) {
          const old = this.watches.get(e.key);
          if (!Number.isSafeInteger(b.seq) || b.seq < 0 || b.seq >= Number.MAX_SAFE_INTEGER) return;
          if (old && old.cursor === b.cursor && old.chat === b.chat && b.seq <= old.seq)
            old.menu?.ack(b.seq);
          if (b.get !== undefined) {
            if (
              !old ||
              old.cursor !== b.cursor ||
              old.chat !== b.chat ||
              typeof b.get !== 'string' ||
              !ws.local ||
              ws.changing ||
              old.until < Date.now() ||
              old.profile !== ws.profile ||
              !peer.library ||
              peer.access !== 2 ||
              e.access !== 2 ||
              (old.chat && !hostChat(old.chat))
            )
              return;
            const data = old.source?.get(b.get);
            if (data)
              void this.send(e.key, { kind: 'chunk', cursor: b.cursor, hash: b.get, data }).catch(() => {});
            return;
          }
          if (b.refresh && peer.library && peer.access === 2 && Date.now() - this.lastRefresh > 3000) {
            this.lastRefresh = Date.now();
            library.rescan();
          }
          const watching = b.chat && ws.local ? hostChat(b.chat) : undefined;
          if (watching?.ready && watching !== ws.active) watching.blur();
          if (old && !old.suspended && old.cursor === b.cursor && old.chat === b.chat) {
            old.until = Date.now() + 14000;
            if (b.seq !== old.seq) old.last = '';
          } else
            this.watches.set(e.key, {
              cursor: b.cursor,
              chat: b.chat,
              chunks: b.chunks === true,
              menu: b.compact === true && peer.access === 2 ? new WatchMenu() : undefined,
              last: '',
              seq: b.seq,
              sent: 0,
              until: Date.now() + 14000,
            });
          // Background WebView timers can be throttled for a minute. A watch
          // itself must wake the catalog even if the PC window is minimized.
          const sub = this.watches.get(e.key)!;
          if (sub.chunks && peer.library && peer.access === 2) library.refresh(true);
          if (Date.now() - sub.sent >= (peer.via === 'Mesh' ? 1800 : 350)) void this.publish(e.key, sub);
        } else if (
          b.kind === 'command' &&
          e.access > 0 &&
          peer.access > 0 &&
          typeof b.id === 'string' &&
          b.command
        ) {
          void this.handle(e.key, b.id, b.command);
        } else if (
          b.kind === 'chunk' &&
          e.key === this.selected &&
          b.cursor === this.cursor &&
          peer.remote === 2
        ) {
          void this.reader?.receive(b.hash, b.data).catch(() => {});
        } else if (b.kind === 'ack' && e.key === this.selected) {
          const req = this.requests.get(b.id);
          if (req?.key !== e.key) return;
          if (b.error) req.reject(b.rejected === true ? new RejectedCommand(String(b.error)) : Error(String(b.error)));
          else if (!b.chat || typeof b.chat === 'string') req.resolve(b.chat);
        } else if (
          b.kind === 'view' &&
          peer.remote > 0 &&
          e.key === this.selected &&
          b.cursor === this.cursor &&
          b.chat === this.chatId &&
          Number.isSafeInteger(b.seq) &&
          b.seq > this.sequence &&
          Array.isArray(b.list)
        ) {
          this.apply(b);
        }
      }
    }
  }
  private async handle(key: string, id: string, cmd: Command) {
    try {
      const response = await actions.once(key, id, () => execute(key, cmd));
      // A transport failure is not a rejected command. Let the client retry
      // the same ID and receive the cached outcome, not a spurious error ACK.
      if (live(key)?.access) await this.send(key, response).catch(() => {});
    } catch (e) {
      if (live(key)?.access) void this.send(key, { kind: 'ack', id, error: errorText(e) }).catch(() => {});
    }
  }
  private async publish(key: string, sub: Subscription) {
    const peer = live(key);
    if (!peer?.access || sub.until < Date.now()) {
      this.watches.delete(key);
      return;
    }
    // Keep opaque folder IDs stable until the watch lease expires. Publishing
    // must not resume until the client has subscribed on the new route.
    if (!peer.via || sub.suspended || sub.publishing || ws.changing) return;
    sub.sent = Date.now();
    const profile = ws.profile;
    const candidate = sub.chat && ws.local ? hostChat(sub.chat) : undefined;
    const c = peer.access >= 2 || candidate?.ready || candidate?.connecting ? candidate : undefined;
    const full = ws.local && sub.chunks && peer.access === 2 && !!peer.library;
    if (!full || !c || (sub.profile && sub.profile !== profile)) sub.menu = undefined;
    const reuseMenu = c && sub.menu?.reuse(c, sub.seq + 1);
    const body: ViewPacket = {
      kind: 'view',
      cursor: sub.cursor,
      seq: sub.seq,
      chat: sub.chat,
      list: full ? [] : legacyDirectory(peer.access >= 2),
      limited: peer.access === 2 && !peer.library,
      attachments: peer.access === 2,
      folders: full && peer.folders ? (ws.runtimes.android ? 'android' : 'windows') : undefined,
      reuseMenu,
      view: c && chatView(c, peer.access >= 2, full, reuseMenu),
      error: !ws.local ? 'На устройстве выключен локальный Pi' : sub.chat && !c ? 'Чат закрыт' : undefined,
    };
    if (full) {
      sub.publishing = true;
      try {
        if (sub.profile !== profile) sub.source = undefined;
        sub.profile = profile;
        const source = (sub.source ??= new SyncSource());
        const list = library.list;
        body.sync = await source.snapshot(list, c?.rows ?? [], library.indexing);
        if (
          this.watches.get(key) !== sub ||
          !live(key)?.library ||
          live(key)?.access !== 2 ||
          !ws.local ||
          ws.changing ||
          profile !== ws.profile ||
          sub.source !== source ||
          list !== library.list ||
          (c && hostChat(c.id) !== c)
        )
          return;
        if (!sub.chat && library.failed)
          body.error = 'Часть папок недоступна. Проверьте их на устройстве выполнения.';
      } catch (e) {
        sub.source = undefined;
        sub.menu = undefined;
        body.reuseMenu = undefined;
        body.view = undefined;
        body.sync = undefined;
        body.error = errorText(e);
      } finally {
        sub.publishing = false;
      }
    } else sub.source = undefined;
    const content = JSON.stringify({ ...body, seq: 0 });
    if (content === sub.last) return;
    sub.last = content;
    body.seq = ++sub.seq;
    if (new TextEncoder().encode(content).length > 700000) {
      sub.menu = undefined;
      body.reuseMenu = undefined;
      body.view = undefined;
      body.sync = undefined;
      body.list = [];
      body.error = 'Слишком большой снимок сессии';
    }
    void this.send(key, body).catch(() => {
      sub.last = '';
    });
  }
  private resetReader() {
    this.reader?.close();
    this.reader = undefined;
    this.snapshot = undefined;
    this.indexing = false;
    this.limited = false;
    if (this.chat) this.chat.earlier = undefined;
  }
  private apply(b: ViewPacket) {
    if (
      !validDirectory(b.list) ||
      (b.view && !validView(b.view)) ||
      (b.sync && (this.device?.remote !== 2 || !validManifest(b.sync)))
    ) {
      this.problem = 'Несовместимый снимок чата. Обновите Axiom2 на обоих устройствах.';
      this.waiting = false;
      return;
    }
    if (b.reuseMenu) {
      // A newer stream may arrive before the first history pages do. Use
      // the last validated packet, never the menu of a previous chat.
      const previous = this.snapshot;
      if (!b.sync || !b.view || previous?.cursor !== b.cursor || !previous.view) {
        this.watch(true);
        return;
      }
      b.view.commands = previous.view.commands;
      b.view.models = previous.view.models;
    }
    this.sequence = b.seq;
    this.folders = b.sync && (b.folders === 'windows' || b.folders === 'android') ? b.folders : undefined;
    if (!b.sync) {
      this.resetReader();
      this.limited = !!b.limited;
      this.catalog.clear();
      this.commit(b, b.list, b.view?.rows ?? [], 0);
      return;
    }
    this.limited = false;
    this.indexing = !!b.sync.indexing;
    this.snapshot = b;
    if (!this.reader) {
      const reader: SyncReader = new SyncReader(
        historyCache(this.state!.key + ':' + this.selected),
        (hash) => {
          if (this.reader === reader) this.watch(false, hash);
        },
        ({ list, rows, offset }) => {
          if (this.reader === reader && this.snapshot && this.device?.remote === 2)
            this.commit(this.snapshot, list, rows, offset);
        },
        (reason) => {
          if (this.reader !== reader) return;
          this.problem = reason;
          this.waiting = false;
          this.resetReader();
          this.catalog.clear();
          this.sequence = 0;
        },
        this.catalog,
      );
      this.reader = reader;
    }
    this.reader.update(b.sync, this.chat?.rows.length);
  }
  private commit(b: ViewPacket, list: Directory, rows: Chat['rows'], offset: number) {
    const v = b.view;
    this.list = list;
    this.recovering = false;
    this.waiting = false;
    this.awaited = 0;
    this.problem = String(b.error || '');
    if (!this.chatId || !v || !this.project) {
      if (this.chat) this.saveDraft();
      this.chat = undefined;
      return;
    }
    let c = this.chat;
    if (!c) {
      c = new Chat(new Project(ws, this.project.name));
      const key = this.selected,
        id = this.chatId,
        project = this.project.id;
      const valid = () => {
        if (
          this.selected !== key || this.chat !== c || this.chatId !== id ||
          !this.device?.via || this.device.remote < 2 || this.recovering
        )
          throw Error('Управление недоступно');
      };
      c.remote = async (action: Action, files) => {
        valid();
        if (action.op === 'prompt' && files?.length) {
          if (!c?.canAttach) throw Error('Для вложений обновите Axiom2 на устройстве выполнения.');
          if (action.text.length > 64000) throw Error('Текст сообщения длиннее 64 000 символов');
          action.upload = await uploadFiles(files, (part) => {
            valid();
            return this.request({ op: 'attach', project, chat: id, ...part });
          });
          valid();
        }
        await this.request({ project, chat: id, ...action });
      };
      const draft = this.drafts.get(key + id);
      c.draft = draft?.draft ?? '';
      c.attachments = draft?.attachments ?? [];
      this.drafts.delete(key + id);
      this.chat = c;
    }
    // Never assign arbitrary properties from a peer to a local Chat instance.
    c.ready = !!v.ready;
    c.connecting = !!v.connecting;
    c.running = !!v.running;
    c.phase = String(v.phase || '');
    c.remoteControl = this.device!.remote >= 2;
    c.historyActions = c.remoteControl && v.historyActions === true;
    c.canAttach = b.attachments === true && c.remoteControl;
    if (v.error || c.error === c.remoteError) c.error = String(v.error || '');
    c.remoteError = String(v.error || '');
    c.queued = v.queued;
    c.name = String(v.name || '');
    c.dialogs = this.device!.remote >= 2 ? v.dialogs : [];
    c.models = this.device!.remote >= 2 ? v.models : [];
    c.model = v.model;
    c.levels = v.levels;
    c.level = v.level;
    c.commands = this.device!.remote >= 2 ? v.commands : [];
    c.stats = v.stats ?? {};
    c.usage = v.usage;
    c.rows = rows;
    c.rowOffset = offset;
    const reader = this.reader;
    c.earlier = reader && offset ? () => reader.earlier() : undefined;
    if (c.streaming.length || v.streaming.length) c.streaming = v.streaming;
  }
  private request(command: Command) {
    const key = this.selected,
      id = crypto.randomUUID();
    return new Promise<string | undefined>((resolve, reject) => {
      const done = () => {
        clearInterval(retry);
        clearTimeout(timeout);
        this.requests.delete(id);
      };
      const attempt = () => {
        if (key === this.selected && live(key)?.via)
          void this.send(key, { kind: 'command', id, command }).catch((e) => {
            if (/Слишком большой|больше 4 МиБ|закрыт/.test(errorText(e)))
              this.requests.get(id)?.reject(Error(errorText(e)));
          });
      };
      const retry = setInterval(attempt, 4500);
      const timeout = setTimeout(() => {
        done();
        reject(Error('Нет подтверждения. Проверьте чат перед повторной отправкой.'));
      }, 60000);
      this.requests.set(id, {
        key,
        control: command.op !== 'open' || !!command.file,
        resolve: (v) => {
          done();
          resolve(v);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      });
      attempt();
    });
  }
  reconnect() {
    if (this.device?.via) return this.refresh();
    if (!this.selected || !this.state?.settings.enabled) return;
    const key = this.selected;
    void this.command('reconnect', { key }).catch((e) => {
      if (this.selected === key && !this.device?.via) this.problem = errorText(e);
    });
  }
  refresh() {
    if (!this.device?.via || !this.device.remote) return;
    this.problem = '';
    this.watch(true, undefined, true);
  }
  async addFolder(path: string) {
    if (!this.available || !this.folders || this.device?.remote !== 2) throw Error('Нет доступа к папкам');
    const id = await this.request({ op: 'folder', project: '', path });
    if (!id) throw Error('Не удалось добавить папку');
    this.refresh();
    return id;
  }
  private watch(reset = false, get?: string, refresh = false) {
    if (reset) {
      this.resetReader();
      this.cursor = crypto.randomUUID();
      this.sequence = 0;
      this.waiting = true;
      this.awaited = Date.now();
    }
    if (!this.device?.via || !this.device.remote) return;
    if (!get) this.lastWatch = Date.now();
    void this.send(this.selected, {
      kind: 'watch',
      chunks: true,
      compact: true,
      refresh,
      get,
      chat: this.chatId,
      cursor: this.cursor,
      seq: this.sequence,
    }).catch(() => {});
  }
  private tick() {
    const now = Date.now();
    if (
      this.device?.via && this.device.remote &&
      now - this.lastWatch > (this.waiting || this.indexing || this.chat?.connecting ? 1200 : 4000)
    )
      this.watch();
    if (this.device?.via) this.reader?.tick(now);
    if (this.waiting && this.device?.via && this.awaited && now - this.awaited > 25000 && !this.problem)
      this.problem = 'Загрузка затянулась. Обновите список проектов или проверьте соединение.';
    uploads.prune((key, id) => live(key)?.access === 2 && !!hostChat(id), now);
    library.refresh(
      [...this.watches].some(
        ([key, sub]) => sub.chunks && sub.until >= now && live(key)?.library && live(key)?.access === 2,
      ),
    );
    for (const [key, sub] of this.watches) {
      if (now - sub.sent >= (live(key)?.via === 'Mesh' ? 1800 : 350)) void this.publish(key, sub);
    }
    if (
      this.state?.settings.transit === 'charging' &&
      this.battery &&
      this.lastPower !== this.battery.charging
    ) {
      this.lastPower = this.battery.charging;
      void this.command('power', { local: this.lastPower }).catch(() => {});
    }
  }
  hasDrafts() {
    return [this.chat, ...this.drafts.values()].some((c) => c && (c.hasDraft || c.sending || c.attaching));
  }
  private saveDraft() {
    if (this.chat) {
      const key = this.selected + this.chatId;
      if (this.chat.hasDraft || this.chat.sending || this.chat.attaching) {
        this.chat.rows = [];
        this.chat.streaming = [];
        this.chat.dialogs = [];
        this.chat.models = [];
        this.drafts.set(key, this.chat);
      } else this.drafts.delete(key);
    }
  }
  private leave() {
    this.resetReader();
    this.saveDraft();
    this.chat = undefined;
    this.chatId = '';
    this.problem = '';
  }
  local() {
    this.opening++;
    for (const req of this.requests.values())
      req.reject(Error('Устройство изменилось. Проверьте отправку в чате.'));
    this.leave();
    this.catalog.clear();
    this.list = [];
    this.folders = undefined;
    this.selected = '';
    this.lastChatId = '';
    this.lastGrant = 0;
    this.selecting = this.recovering = this.waiting = false;
  }
  // Return to the directory without disconnecting the peer or stopping its Pi.
  // Invalidate a late open ACK and stop requesting transcript pages on this watch.
  browse() {
    if (!this.selected || (!this.chatId && !this.selecting)) return;
    this.opening++;
    this.selecting = false;
    if (this.chat) this.lastChatId = this.chatId;
    this.leave();
    this.watch(true);
  }
  choose(k: string) {
    const peer = live(k);
    if (!peer?.via || !peer.remote) return;
    ws.devicesOpen = false;
    if (k === this.selected) return;
    this.local();
    panel.visible = false;
    this.selected = k;
    this.lastGrant = peer.remote;
    this.watch(true);
  }
  async open(project: string, id?: string, file?: string, create = false) {
    if (!this.available) return;
    if (!create && id && id === this.chatId && this.chat?.ready) return;
    const key = this.selected,
      opening = ++this.opening;
    this.problem = '';
    this.selecting = true;
    try {
      const target = await this.request({ op: create ? 'new' : 'open', project, chat: id, file });
      if (key !== this.selected || opening !== this.opening || !target) return;
      this.leave();
      this.chatId = target;
      this.watch(true);
    } catch (e) {
      if (key === this.selected && opening === this.opening) this.problem = errorText(e);
    } finally {
      if (opening === this.opening) this.selecting = false;
    }
  }
  async importProject(t: Transfer) {
    if (!t.receive || t.status !== 'Готово' || t.sync || !ws.local || ws.changing) throw Error('Проект недоступен');
    const args = { profile: ws.profile, path: t.path };
    const cwd = await invoke<string>('import_project', args);
    this.local();
    await ws.connect(cwd);
    if (!ws.ready || ws.cwd !== cwd) throw Error(ws.error || 'Не удалось открыть полученный проект');
    if (t.history) {
      await invoke('import_project', { ...args, cwd });
      await ws.project?.list();
    }
    ws.devicesOpen = false;
  }
}
export const devices = new Devices();
