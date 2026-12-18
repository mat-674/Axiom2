import { invoke } from '@tauri-apps/api/core';
import { tick } from 'svelte';

// Keep xterm and its CSS out of the initial WebView bundle.
export const panel = $state({ loaded: false, visible: false, maximized: false, count: 0, dirty: false });

export function toggleTerminal() {
  panel.loaded = true;
  panel.visible = !panel.visible;
  if (!panel.visible) void tick().then(() => document.getElementById('prompt')?.focus());
}

export function resetTerminal() {
  Object.assign(panel, { loaded: false, visible: false, maximized: false, count: 0, dirty: false });
}

export async function stopTerminals() {
  const loaded = panel.loaded;
  resetTerminal();
  if (loaded) await invoke('terminal_close_all');
}
