import { attach, type Attachment } from './attachments.ts';
import { digest } from './device-sync.ts';

// Only the sender's explicitly submitted files travel to the Pi host. Keep
// uploads in memory, scoped to this peer AND this chat, never on disk or in a view.
const maxLength = 16 * 1024 * 1024;
const partSize = 384 * 1024;
const invalid = 'Не удалось проверить вложения. Отправьте их ещё раз.';
export type Part = { upload: string; index: number; data: string };

export async function uploadFiles(files: Attachment[], send: (part: Part) => Promise<unknown>) {
  const json = JSON.stringify(files);
  if (json.length > maxLength) throw Error('Слишком большой объём вложений');
  const upload = await digest(json);
  for (let start = 0, index = 0; start < json.length; index++) {
    // Base64 can use larger chunks. Leave room for JSON and Go HTML escapes
    // in text, including on the smallest transport (Mesh).
    let end = Math.min(start + partSize, json.length);
    if (/[^A-Za-z0-9+/=]/.test(json.slice(start, end))) end = Math.min(end, start + 96 * 1024);
    if (end < json.length && /[\ud800-\udbff]/.test(json[end - 1])) end--;
    await send({ upload, index, data: json.slice(start, end) });
    start = end;
  }
  return upload;
}

type Upload = { key: string; chat: string; hash: string; at: number; parts: string[]; size: number };
export class Uploads {
  private items = new Map<string, Upload>();
  prune(allowed: (key: string, chat: string) => boolean, now = Date.now()) {
    for (const [id, item] of this.items)
      if (now - item.at > 90000 || !allowed(item.key, item.chat)) this.items.delete(id);
  }
  add(key: string, chat: string, { upload, index, data }: Part) {
    if (
      typeof upload !== 'string' ||
      !/^[0-9a-f]{64}$/.test(upload) ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= 192 ||
      typeof data !== 'string' ||
      !data ||
      data.length > partSize
    )
      throw Error(invalid);
    const id = key + ':' + chat;
    if (index === 0) {
      if (this.items.size >= 4 && !this.items.has(id)) throw Error('Завершите другие отправки вложений');
      this.items.set(id, { key, chat, hash: upload, at: Date.now(), parts: [], size: 0 });
    }
    const item = this.items.get(id);
    if (!item || item.hash !== upload || item.parts.length !== index || item.size + data.length > maxLength)
      throw Error(invalid);
    item.at = Date.now();
    item.size += data.length;
    item.parts.push(data);
  }
  async take(key: string, chat: string, upload: string, imagesAllowed: boolean) {
    const id = key + ':' + chat;
    const item = this.items.get(id);
    if (!item || item.hash !== upload || Date.now() - item.at > 90000) throw Error(invalid);
    this.items.delete(id);
    const data = item.parts.join('');
    if ((await digest(data)) !== upload) throw Error(invalid);
    let files: File[];
    const kinds: string[] = [];
    try {
      const raw = JSON.parse(data);
      if (!Array.isArray(raw) || !raw.length || raw.length > 10) throw Error();
      files = raw.map((f) => {
        if (typeof f?.name !== 'string' || !f.name || f.name.length > 512 || /[\0\r\n/\\]/.test(f.name))
          throw Error();
        kinds.push(f.type);
        if (f.type === 'text' && typeof f.text === 'string') return new File([f.text], f.name);
        if (f.type !== 'image' || typeof f.data !== 'string') throw Error();
        const binary = atob(f.data);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
        return new File([bytes], f.name, { type: 'application/octet-stream' });
      });
    } catch {
      throw Error(invalid);
    }
    // Do not trust the peer's sizes, MIME types or model capability check.
    const validated = await attach([], files, imagesAllowed);
    if (validated.some((file, i) => file.type !== kinds[i])) throw Error(invalid);
    return validated;
  }
}
