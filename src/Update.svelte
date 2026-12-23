<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import UpdateControls from './components/UpdateControls.svelte';

  let {
    copy,
    busy = $bindable(false),
    disabled = false,
  }: {
    copy?: { path: string; version: string; machine: boolean; client: boolean };
    busy?: boolean;
    disabled?: boolean;
  } = $props();
  const win = getCurrentWindow();
  let installed = $state(false);
  let error = $state('');

  function cancel() {
    if (!busy) void win.close();
  }
  async function update() {
    if (busy || disabled) return;
    busy = true;
    error = '';
    try {
      if (!installed) {
        await invoke('setup_update', { copy });
        installed = true;
      }
      await invoke('setup_launch');
      await win.close();
    } catch (e) {
      error = String(e);
      busy = false;
    }
  }
  onMount(() => {
    if (!copy && location.hash === '#resume') void update();
  });
</script>

<svelte:head><title>Обновление Axiom2</title></svelte:head>
<svelte:window
  onkeydown={(event) => {
    if (event.key === 'Escape') cancel();
  }}
/>
<div class="updater" class:shell={!copy} data-tauri-drag-region>
  {#if error}<div class="error" role="alert">{error}</div>{/if}
  <UpdateControls {update} {cancel} {busy} {disabled} locked={busy} percent={installed ? 100 : undefined} />
</div>

<style>
  .updater {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .updater:not(.shell) {
    margin-top: 20px;
  }
  .updater.shell {
    justify-content: center;
    padding-inline: 23px;
    background: var(--panel);
    border: 1px solid var(--edge);
    font-size: 14px;
  }
  .error {
    color: var(--danger);
    font-size: 12px;
    line-height: 16px;
    max-height: 32px;
    overflow: auto;
    overflow-wrap: anywhere;
    user-select: text;
  }
</style>
