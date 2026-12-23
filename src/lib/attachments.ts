export type ImageBlock = { type: 'image'; mimeType: string; data: string };
export type Attachment = { name: string; size: number } & ({ type: 'text'; text: string } | ImageBlock);

const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const maxBytes = 10 * 1024 * 1024;
const maxText = 256 * 1024;

function imageType(b: Uint8Array) {
  const starts = (...bytes: number[]) => bytes.every((v, i) => b[i] === v);
  if (starts(137, 80, 78, 71, 13, 10, 26, 10)) return 'image/png';
  if (starts(255, 216, 255)) return 'image/jpeg';
  if (starts(71, 73, 70, 56) && (b[4] === 55 || b[4] === 57) && b[5] === 97) return 'image/gif';
  if (starts(82, 73, 70, 70) && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP') return 'image/webp';
}

export function imageUrl(block: { type: string; mimeType?: string; data?: string }) {
  return block.type === 'image' && block.mimeType && imageTypes.includes(block.mimeType) && block.data
    ? `data:${block.mimeType};base64,${block.data}`
    : undefined;
}

export async function attach(current: Attachment[], files: File[], imagesAllowed: boolean) {
  if (current.length + files.length > 10 || [...current, ...files].reduce((n, f) => n + f.size, 0) > maxBytes)
    throw Error('Можно прикрепить до 10 файлов общим размером до 10 МиБ.');
  const result = [...current];
  let textBytes = current.reduce((n, f) => n + (f.type === 'text' ? f.size : 0), 0);
  for (const file of files) {
    const { name, size } = file;
    if (!size) throw Error(`${name}: пустой файл.`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mimeType = imageType(bytes);
    if (mimeType) {
      if (!imagesAllowed) throw Error(`${name}: выберите модель с поддержкой изображений.`);
      // Keep chunks below WebView's function argument limit.
      let raw = '';
      for (let i = 0; i < bytes.length; i += 32768)
        raw += String.fromCharCode(...bytes.subarray(i, i + 32768));
      result.push({ type: 'image', name, size, mimeType, data: btoa(raw) });
    } else {
      textBytes += size;
      if (textBytes > maxText) throw Error('Общий размер текстовых вложений — до 256 КиБ.');
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (/[\x00-\x08\x0e-\x1f]/.test(text) || text.startsWith('%PDF-') || imageTypes.includes(file.type))
          throw Error();
        result.push({ type: 'text', name, size, text });
      } catch {
        throw Error(`${name}: поддерживаются текст UTF-8, PNG, JPEG, WebP и GIF.`);
      }
    }
  }
  return result;
}

// The RPC persists text files inline. Fold only complete, unambiguous trailing
// blocks so ordinary prompts (and the original text for copying) stay intact.
const fileMarker = '\n\nФайл: "';
export function splitFiles(message: string) {
  const files: { name: string; text: string }[] = [];
  // Pi appends resize/omission notes AFTER the last fence when images
  // accompany text files. Match only these trailing notes; otherwise a
  // resized phone photo could expose the whole text attachment in a view.
  const hints = message.lastIndexOf('\n\n[Image');
  let end =
    hints >= 0 &&
    message
      .slice(hints + 2)
      .split('\n')
      .every((line) => /^\[Image(?: omitted: | converted from |: original )[^\]\r\n]{1,512}\]$/.test(line))
      ? hints
      : message.length;
  const notes = message.slice(end);
  while (files.length < 10 && message.endsWith('```', end)) {
    const fenceStart = message.lastIndexOf('\n', end - 1);
    const fence = message.slice(fenceStart + 1, end);
    if (fenceStart < 0 || !/^`{3,}$/.test(fence)) break;
    const start = message.lastIndexOf(`\n${fence}\n`, fenceStart - fence.length - 2);
    if (start < 0) break;
    const header = message.lastIndexOf(fileMarker, start);
    if (header < 0) break;
    try {
      const name = JSON.parse(message.slice(header + fileMarker.length - 1, start));
      if (typeof name !== 'string') break;
      files.unshift({ name, text: message.slice(start + fence.length + 2, fenceStart) });
      end = header;
    } catch {
      break;
    }
  }
  return { text: message.slice(0, end) + notes, files };
}

// Use the original local payload, never the redacted preview from a peer.
export function editedContent(
  row: { text: string; skill?: string; images?: string[] },
  text: string,
  imagesAllowed: boolean,
) {
  const files: Attachment[] = splitFiles(row.text).files.map((f) => ({ ...f, type: 'text', size: 0 }));
  for (const url of row.images ?? []) {
    const comma = url.indexOf(',');
    const mimeType = url.slice(5, url.indexOf(';'));
    if (comma < 0 || !imageTypes.includes(mimeType)) throw Error('Не удалось восстановить изображение');
    files.push({ type: 'image', name: 'Изображение', size: 0, mimeType, data: url.slice(comma + 1) });
  }
  return promptContent(row.skill ? `/skill:${row.skill} ${text}` : text, files, imagesAllowed);
}

export function promptContent(draft: string, attachments: Attachment[], imagesAllowed: boolean) {
  if (!attachments.length) return { message: draft };
  const parts = [draft || `Вложения: ${attachments.map((f) => f.name).join(', ')}`];
  const images: ImageBlock[] = [];
  for (const file of attachments) {
    if (file.type === 'image') {
      if (!imagesAllowed) throw Error('Выберите модель с поддержкой изображений или уберите изображения.');
      images.push({ type: 'image', mimeType: file.mimeType, data: file.data });
    } else {
      let length = 3;
      for (const match of file.text.matchAll(/`{3,}/g)) length = Math.max(length, match[0].length + 1);
      const fence = '`'.repeat(length);
      parts.push(`Файл: ${JSON.stringify(file.name)}\n${fence}\n${file.text}\n${fence}`);
    }
  }
  return { message: parts.join('\n\n'), ...(images.length ? { images } : {}) };
}
