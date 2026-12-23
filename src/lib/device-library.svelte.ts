import { invoke } from '@tauri-apps/api/core';
import { ws, Project } from './workspace.svelte.ts';
import { basename, type Session } from './types.ts';
import type { Directory } from './device-protocol.ts';

// A cold project is only an opaque ID plus metadata. It enters the running
// workspace on an explicit authorized open, never while enumerating folders.
class Folder {
  project: Project;
  sessions = $state.raw<Session[]>([]);
  source = $state.raw<Session[]>();
  scanned = 0;
  failed = $state(false);
  constructor(project: Project) {
    this.project = project;
  }
  entries = $derived.by(() => {
    const p = this.project;
    const live = new Set(p.chats.map((c) => c.file));
    // A rescan also sees external additions/deletions. Only overlay a newer
    // sidebar while its corresponding scan is still in flight.
    const fresh = this.source !== p.sessions;
    const files = new Map((fresh ? p.sessions : this.sessions).map((s) => [s.file, s]));
    if (fresh && p.more) for (const s of this.sessions) if (!files.has(s.file)) files.set(s.file, s);
    return [...files.values()].filter((s) => !live.has(s.file) && s.file !== p.removing);
  });
  directory = $derived.by(() => ({
    id: this.project.id,
    name: basename(this.project.cwd),
    chats: [
      ...this.project.chats.map((c) => ({ id: c.id, title: c.title.slice(0, 100), indicator: c.indicator })),
      ...this.entries.map((s) => ({ file: s.file, title: s.title.slice(0, 100) })),
    ],
  }));
}

class Library {
  private profile = ws.profile;
  private folders = $state.raw<Folder[]>([]);
  private scanning = false;
  private wanted = false;
  indexing = $state(false);
  failed = $derived(this.folders.some((f) => f.failed));
  list: Directory = $derived(this.folders.map((f) => f.directory));

  rescan() {
    for (const f of this.folders) f.scanned = 0;
  }
  refresh(needed: boolean) {
    this.wanted = needed && ws.local;
    if (this.profile !== ws.profile || !this.wanted) {
      this.profile = ws.profile;
      if (this.folders.length) this.folders = [];
      this.indexing = false;
    }
    if (!this.wanted || ws.changing) return;
    const existing = new Map(this.folders.map((f) => [f.project.cwd, f]));
    const open = new Map(ws.projects.map((p) => [p.cwd, p]));
    const next = [...new Set([...ws.recent, ...open.keys()])].map((path) => {
      const p = open.get(path);
      const old = existing.get(path);
      return old && (!p || p === old.project) ? old : new Folder(p ?? new Project(ws, path));
    });
    if (next.length !== this.folders.length || next.some((f, i) => f !== this.folders[i]))
      this.folders = next;
    if (this.scanning) return;
    const due = next.filter(
      (f) => f.source !== f.project.sessions || Date.now() - f.scanned > (f.failed ? 10000 : 60000),
    );
    this.indexing = due.some((f) => !f.scanned);
    if (!due.length) return;
    this.scanning = true;
    // Two bounded readers; one slow project must not block all the others.
    const scan = async () => {
      while (this.wanted && due.length && this.profile === ws.profile) {
        const f = due.shift()!;
        if (!this.folders.includes(f)) continue;
        const p = f.project;
        const source = p.sessions;
        try {
          const sessions = new Map<string, Session>();
          let after: Pick<Session, 'modified' | 'file'> | undefined;
          for (;;) {
            if (!this.wanted || this.profile !== ws.profile || !this.folders.includes(f)) break;
            const page: Session[] = await invoke('list_sessions', {
              profile: this.profile,
              cwd: p.cwd,
              limit: 250,
              after,
            });
            for (const s of page.slice(0, 250)) sessions.set(s.file, s);
            if (page.length <= 250) break;
            const { file, modified } = page[249];
            after = { file, modified };
          }
          if (p.sessions !== source) continue;
          f.sessions = [...sessions.values()];
          f.failed = false;
        } catch {
          f.failed = true;
          f.sessions = p.sessions;
        }
        f.source = source;
        f.scanned = Date.now();
      }
    };
    void Promise.all([scan(), scan()]).finally(() => {
      this.scanning = false;
      this.indexing = false;
    });
  }
  resolve(id: string) {
    if (ws.profile !== this.profile || !this.wanted) return;
    const folder = this.folders.find((f) => f.project.id === id);
    if (!folder) return;
    const project = folder.project;
    const open = ws.projects.find((p) => p.cwd === project.cwd);
    if (open ? open !== project : !ws.recent.includes(project.cwd)) return;
    return folder;
  }
}
export const library = new Library();
