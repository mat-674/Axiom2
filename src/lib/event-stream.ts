// Counterpart to link::send_event. Tauri delivers each channel in index order.
// This envelope is created by the native bridge, never by a remote packet.
export type Fragment = { fragment: string; last: boolean };
// Modern WebViews decode directly into bytes. Older Android builds still
// avoid Uint8Array.from's per-character iterator and temporary array.
const nativeDecode = (Uint8Array as typeof Uint8Array & { fromBase64?: (s: string) => Uint8Array }).fromBase64;
function decode(fragment: string) {
  if (nativeDecode) return nativeDecode(fragment);
  const raw = atob(fragment);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
export function eventStream<T extends object>(dispatch: (event: T) => void, failed: () => void) {
  let decoder = new TextDecoder('utf-8', { fatal: true });
  let parts: string[] = [];
  return (event: T | Fragment) => {
    if (!('fragment' in event)) {
      if (parts.length) {
        parts = [];
        decoder = new TextDecoder('utf-8', { fatal: true });
        failed();
      }
      dispatch(event);
      return;
    }
    let value: T;
    try {
      const bytes = decode(event.fragment);
      parts.push(decoder.decode(bytes, { stream: !event.last }));
      if (!event.last) return;
      value = JSON.parse(parts.join(''));
    } catch {
      decoder = new TextDecoder('utf-8', { fatal: true });
      parts = [];
      failed();
      return;
    }
    parts = [];
    dispatch(value);
  };
}
