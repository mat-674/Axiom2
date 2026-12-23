import { validRow, wireRow, type Directory, type Manifest } from './device-protocol.ts';
import type { Row } from './messages.ts';

// Keep packets comfortably below the Mesh limit, including nested JSON escapes.
// A page boundary is stable when Pi appends rows; one long message can span blocks.
export const blockSize = 24576;
const pageSize = 40;
const maxBlocks = 2048;
const signature = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();
export async function digest(data: string) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(data));
  return Array.from(new Uint8Array(bytes), (v) => v.toString(16).padStart(2, '0')).join('');
}

export function validManifest(m: Manifest) {
  if (!m || !Array.isArray(m.catalog) || !Array.isArray(m.history) || m.history.length > maxBlocks)
    return false;
  let count = 0;
  return [m.catalog, ...m.history].every(
    (page) =>
      Array.isArray(page) &&
      page.length > 0 &&
      (count += page.length) <= maxBlocks &&
      page.every((hash) => typeof hash === 'string' && signature.test(hash)),
  );
}

export function validDirectory(list: Directory) {
  const label = (v: unknown, length: number) => typeof v === 'string' && v.length <= length;
  const projects = new Set<string>();
  const live = new Set<string>();
  const unique = (ids: Set<string>, id: string | undefined) => {
    if (!id || !label(id, 40) || ids.has(id)) return false;
    ids.add(id);
    return true;
  };
  return (
    Array.isArray(list) &&
    list.every(
      (p) =>
        p &&
        label(p.name, 512) &&
        unique(projects, p.id) &&
        Array.isArray(p.chats) &&
        p.chats.every(
          (c) =>
            c &&
            label(c.title, 200) &&
            (c.indicator === undefined || label(c.indicator, 20)) &&
            ((unique(live, c.id) && c.file === undefined) ||
              (label(c.file, 512) && c.id === undefined && !!c.file && !/[/\\:\0]/.test(c.file))),
        ),
    )
  );
}

type Block = { hash: string; data: string };
async function split(json: string, previous: Block[] = []): Promise<Block[]> {
  const blocks: Promise<Block>[] = [];
  for (let start = 0; start < json.length;) {
    if (blocks.length >= maxBlocks) throw Error('Превышен размер истории');
    let end = Math.min(start + blockSize, json.length);
    // Never cut a Unicode scalar in half: Rust's JSON decoder rejects lone surrogates.
    if (end < json.length && /[\ud800-\udbff]/.test(json[end - 1])) end--;
    const data = json.slice(start, end);
    const old = previous[blocks.length];
    blocks.push(old?.data === data ? Promise.resolve(old) : digest(data).then((hash) => ({ hash, data })));
    start = end;
  }
  return Promise.all(blocks);
}

// One source per active subscription. Never serve a peer's arbitrary hash from
// a global cache: only the current authorized manifest can answer a request.
export class SyncSource {
  private directory?: Directory;
  private catalog: Block[] = [];
  private pages: { rows: Row[]; blocks: Block[] }[] = [];
  private manifest?: Manifest;
  private allowed = new Map<string, string>();
  get(hash: string) {
    return this.allowed.get(hash);
  }
  async snapshot(list: Directory, rows: Row[], indexing = false): Promise<Manifest> {
    // Rows may be replaced in the same array. Check their identities before
    // allocating slices, re-hashing pages or rebuilding the authorized index.
    if (this.manifest && list === this.directory && this.pages.length === Math.ceil(rows.length / pageSize) &&
      this.pages.every((page, i) => page.rows.length === Math.min(pageSize, rows.length - i * pageSize) &&
        page.rows.every((row, j) => row === rows[i * pageSize + j])))
      return { ...this.manifest, indexing };
    const catalog = list === this.directory ? this.catalog : await split(JSON.stringify(list), this.catalog);
    const pages: typeof this.pages = [];
    let total = catalog.length;
    for (let start = 0; start < rows.length; start += pageSize) {
      const page = rows.slice(start, start + pageSize);
      const old = this.pages[pages.length];
      // Transcript replaces completed/tool rows rather than mutating them in place.
      const blocks =
        old && old.rows.length === page.length && page.every((r, i) => r === old.rows[i])
          ? old.blocks
          : await split(JSON.stringify(page.map((r) => wireRow(r))), old?.blocks);
      if ((total += blocks.length) > maxBlocks) throw Error('Превышен размер истории');
      pages.push({ rows: page, blocks });
    }
    this.directory = list;
    this.catalog = catalog;
    this.pages = pages;
    this.allowed.clear();
    const hashes = (blocks: Block[]) =>
      blocks.map(({ hash, data }) => {
        this.allowed.set(hash, data);
        return hash;
      });
    this.manifest = { catalog: hashes(catalog), history: pages.map((p) => hashes(p.blocks)), indexing };
    return this.manifest;
  }
}

export type Cache = {
  get: (hash: string) => Promise<string | undefined>;
  put: (hash: string, data: string) => void;
};
export type Snapshot = { list: Directory; rows: Row[]; offset: number };

// Only authenticated manifests select cache entries. Never display a stale
// prefix mixed with an unverified tail, even while the live stream advances.
export class SyncReader {
  private cache: Cache;
  private catalog: Map<string, string>;
  private fetch: (hash: string) => void;
  private commit: (snapshot: Snapshot) => void;
  private fail: (reason: string) => void;
  private manifest?: Manifest;
  private blocks = new Map<string, string>();
  private pending = new Map<string, { sent: number; attempts: number; history: boolean }>();
  private wanted = new Map<string, boolean>();
  private depth = 2;
  private length = 0;
  private extending?: () => void;
  private directory = '';
  private pages: { key: string; rows: Row[] }[] = [];
  private list: Directory = [];
  private rows: Row[] = [];
  constructor(
    cache: Cache,
    fetch: (hash: string) => void,
    commit: (s: Snapshot) => void,
    fail: (s: string) => void,
    catalog = new Map<string, string>(),
  ) {
    this.catalog = catalog;
    this.cache = cache;
    this.fetch = fetch;
    this.commit = commit;
    this.fail = fail;
  }
  close() {
    this.blocks.clear();
    this.suspend();
  }
  // Same peer, chat and grant only. Invalidate in-flight reads. The next fresh
  // manifest can reuse previously verified blocks, never unverified cache data.
  suspend() {
    this.manifest = undefined;
    this.pending.clear();
    this.wanted.clear();
    this.extending?.();
    this.extending = undefined;
  }
  update(manifest: Manifest, existingRows = 0) {
    if (!validManifest(manifest)) return this.error('Некорректный список блоков');
    const previous = this.length;
    this.length = manifest.history.length;
    // A cold Pi first reports an empty connecting state. Do not treat its
    // first actual transcript as thousands of newly appended messages.
    // A replacement reader for the same open chat (e.g. after Android's
    // document picker) must reverify the visible prefix, not jump to the tail.
    if (!previous) this.depth = Math.max(2, Math.ceil(existingRows / pageSize));
    else if (manifest.history.length < previous) this.depth = 2;
    else if (manifest.history.length > previous) this.depth += manifest.history.length - previous;
    this.manifest = manifest;
    this.plan();
  }
  earlier() {
    if (!this.manifest || this.extending || this.depth >= this.manifest.history.length)
      return Promise.resolve();
    this.depth += 2;
    return new Promise<void>((resolve) => {
      this.extending = resolve;
      this.plan();
    });
  }
  private plan() {
    const m = this.manifest!;
    this.wanted.clear();
    for (const hash of m.catalog) {
      this.wanted.set(hash, false);
      // Only pre-verified blocks from the last catalog of this connection.
      const verified = this.catalog.get(hash);
      if (verified) this.blocks.set(hash, verified);
    }
    for (const page of m.history.slice(-this.depth).reverse())
      for (const hash of page) this.wanted.set(hash, true);
    for (const key of this.blocks.keys()) if (!this.wanted.has(key)) this.blocks.delete(key);
    for (const key of this.pending.keys()) if (!this.wanted.has(key)) this.pending.delete(key);
    this.pump();
  }
  private pump() {
    if (!this.manifest) return;
    for (const [hash, history] of this.wanted) {
      if (this.pending.size >= 3) break;
      if (this.blocks.has(hash) || this.pending.has(hash)) continue;
      const job = { sent: Date.now(), attempts: 0, history };
      this.pending.set(hash, job);
      if (history) void this.read(hash, job);
      else this.request(hash);
    }
    if (this.pending.size === 0) this.render(this.manifest);
  }
  private async read(hash: string, job: object) {
    try {
      const cached = await this.cache.get(hash);
      if (this.pending.get(hash) !== job) return;
      if (cached && (await this.receive(hash, cached, true))) return;
    } catch {
      /* IndexedDB is optional. */
    }
    if (this.pending.get(hash) === job) this.request(hash);
  }
  private request(hash: string) {
    const job = this.pending.get(hash);
    if (!job) return;
    job.sent = Date.now();
    job.attempts++;
    this.fetch(hash);
  }
  tick(now: number) {
    for (const [hash, job] of this.pending) {
      if (now - job.sent < 5000) continue;
      if (job.attempts >= 5) return this.error('Не удалось сверить историю. Переподключитесь к чату.');
      this.request(hash);
    }
  }
  async receive(hash: string, data: string, cached = false) {
    const job = this.pending.get(hash);
    if (!job || typeof data !== 'string' || !data || data.length > blockSize) return false;
    let verified: boolean;
    try {
      verified = (await digest(data)) === hash;
    } catch {
      if (this.pending.get(hash) === job)
        this.error('Не удалось проверить SHA-256. Обновите Android System WebView.');
      return false;
    }
    if (this.pending.get(hash) !== job) return false;
    if (!verified) {
      if (!cached && job.attempts < 5) this.request(hash);
      return false;
    }
    this.pending.delete(hash);
    this.blocks.set(hash, data);
    if (!cached && job.history) this.cache.put(hash, data);
    this.pump();
    return true;
  }
  private render(m: Manifest) {
    const decode = (hashes: string[]) => JSON.parse(hashes.map((h) => this.blocks.get(h)).join(''));
    const catalog = m.catalog.join('');
    const pages = m.history.slice(-this.depth);
    const keys = pages.map((p) => p.join(''));
    try {
      if (catalog !== this.directory) {
        const list = decode(m.catalog);
        if (!validDirectory(list)) throw Error();
        this.catalog.clear();
        for (const hash of m.catalog) this.catalog.set(hash, this.blocks.get(hash)!);
        this.directory = catalog;
        this.list = list;
      }
      if (keys.length !== this.pages.length || keys.some((key, i) => key !== this.pages[i].key)) {
        // Prepending pages or changing the tail shouldn't parse or rerender
        // existing Markdown. Recheck page lengths even for reused pages.
        const previous = new Map(this.pages.map((p) => [p.key, p.rows]));
        this.pages = pages.map((page, index) => {
          const key = keys[index];
          const known = previous.get(key);
          const rows = known ?? decode(page);
          if (
            !Array.isArray(rows) ||
            !rows.length ||
            rows.length > pageSize ||
            (index < pages.length - 1 && rows.length !== pageSize) ||
            (!known && !rows.every(validRow))
          )
            throw Error();
          return { key, rows: rows as Row[] };
        });
        this.rows = this.pages.flatMap((p) => p.rows);
      }
    } catch {
      return this.error('Несовместимый формат истории');
    }
    this.commit({ list: this.list, rows: this.rows, offset: (m.history.length - pages.length) * pageSize });
    this.extending?.();
    this.extending = undefined;
  }
  private error(reason: string) {
    this.close();
    this.fail(reason);
  }
}
