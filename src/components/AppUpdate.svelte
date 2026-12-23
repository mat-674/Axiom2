<script lang="ts">
  import { Channel, invoke } from '@tauri-apps/api/core';
  import { LoaderCircle, RefreshCw } from '@lucide/svelte';
  import { onMount } from 'svelte';
  import { version } from '../../package.json';
  import { displayVersion, errorText } from '../lib/types.ts';
  import { ws } from '../lib/workspace.svelte.ts';
  import { panel } from '../lib/terminal.svelte.ts';
  import { devices } from '../lib/devices.svelte.ts';
  import Modal from './Modal.svelte';
  import UpdateControls from './UpdateControls.svelte';

  type Release = { version: string; digest: string };
  let repo = $state<string | null>();
  let release = $state.raw<Release | null>();
  let checking = $state(false);
  let download = $state.raw<Channel<number>>();
  let cancelling = $state(false);
  let percent = $state<number>();
  let error = $state('');
  const blocked = $derived(ws.busy || !!ws.indexing || checking);
  const locked = $derived(cancelling || (!!download && (percent == null || percent === 100)));

  onMount(() => {
    invoke<string | null>('app_update_source')
      .then((value) => (repo = value))
      .catch((e) => (error = errorText(e)));
  });

  async function check() {
    if (blocked || !repo) return;
    checking = true;
    release = undefined;
    error = '';
    try {
      release = await invoke<Release | null>('check_app_update');
    } catch (e) {
      error = errorText(e);
    } finally {
      checking = false;
    }
  }

  async function cancel() {
    if (!download) {
      release = undefined;
      return;
    }
    if (locked) return;
    cancelling = true;
    try {
      await invoke('cancel_app_update', { id: download.id });
    } catch (e) {
      error = errorText(e);
      cancelling = false;
    }
  }

  async function install() {
    if (blocked || !release || download) return;
    // The verified installer restarts Axiom2 without another confirmation.
    if (ws.hasDraft || devices.hasDrafts() || panel.count) {
      error = 'Перед обновлением сохраните черновики и закройте вкладки терминала.';
      release = undefined;
      return;
    }
    ws.changing = true;
    error = '';
    const progress = new Channel<number>((value) => {
      if (download === progress) percent = value;
    });
    download = progress;
    try {
      await invoke('install_app_update', { version: release.version, digest: release.digest, progress });
    } catch (e) {
      error = errorText(e);
    } finally {
      download = release = percent = undefined;
      cancelling = ws.changing = false;
    }
  }
</script>

<section aria-label="Обновление Axiom2">
  <div class="head">
    <strong>Axiom2 {displayVersion(version)}</strong>
    {#if checking}
      <span role="status"><LoaderCircle class="spin" size={14} />Проверяем выпуск…</span>
    {:else if repo}
      <button class="link" disabled={blocked} onclick={check}>
        <RefreshCw size={13} />Проверить обновления Axiom2
      </button>
    {/if}
  </div>
  {#if error}<p class="problem" role="alert">{error}</p>
  {:else if repo === null}<p>Локальная сборка без канала обновлений Axiom2.</p>
  {:else if release === null}<p role="status">Установлена последняя стабильная версия Axiom2.</p>{/if}
</section>

{#if release}
  <Modal label={`Обновление Axiom2 до ${displayVersion(release.version)}`} close={cancel}>
    <div class="update">
      <UpdateControls update={install} {cancel} busy={!!download} disabled={blocked} {locked} {percent} />
    </div>
  </Modal>
{/if}

<style>
  section {
    margin-top: 20px;
    font-size: 12px;
  }
  .head,
  span {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .head {
    justify-content: space-between;
  }
  span {
    color: var(--accent);
  }
  p {
    margin: 8px 0;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  :global(dialog):has(.update) {
    width: min(344px, 92vw);
  }
  .update {
    padding: 24px;
  }
</style>
