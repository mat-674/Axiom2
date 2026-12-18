<script lang="ts">
  import { Channel, invoke } from '@tauri-apps/api/core';
  import { Download, LoaderCircle, RefreshCw } from '@lucide/svelte';
  import { onMount } from 'svelte';
  import { version } from '../../package.json';
  import { displayVersion, errorText } from '../lib/types.ts';
  import { ws } from '../lib/workspace.svelte.ts';
  import { panel } from '../lib/terminal.svelte.ts';

  type Release = { version: string; size: number; notes: string; digest: string };
  let repo = $state<string | null>();
  let release = $state.raw<Release | null>();
  let task = $state<'check' | 'install'>();
  let percent = $state(0);
  let error = $state('');
  let confirm = $state(false);
  const blocked = $derived(!!task || ws.busy || !!ws.indexing);
  onMount(() => {
    invoke<string | null>('app_update_source')
      .then((value) => (repo = value))
      .catch((e) => (error = errorText(e)));
  });

  async function check() {
    if (blocked || !repo) return;
    task = 'check';
    release = undefined;
    confirm = false;
    error = '';
    try {
      release = await invoke<Release | null>('check_app_update');
    } catch (e) {
      error = errorText(e);
    } finally {
      task = undefined;
    }
  }
  async function install() {
    if (blocked || !confirm || !release) return;
    ws.changing = true;
    task = 'install';
    percent = 0;
    error = '';
    try {
      const progress = new Channel<number>();
      progress.onmessage = (value) => (percent = value);
      await invoke('install_app_update', { version: release.version, digest: release.digest, progress });
    } catch (e) {
      error = errorText(e);
      confirm = false;
      release = undefined;
    } finally {
      ws.changing = false;
      task = undefined;
    }
  }
</script>

<section aria-label="Обновление Axiom2">
  <div class="head">
    <strong>Axiom2 · {displayVersion(version)}</strong>
    {#if task}
      <span role="status">
        <LoaderCircle class="spin" size={14} />{task === 'check'
          ? 'Проверяем выпуск…'
          : percent === 100
            ? 'Проверяем установщик…'
            : `Загрузка · ${percent}%`}
      </span>
    {:else if repo}
      <button class="link" disabled={blocked} onclick={check}>
        <RefreshCw size={13} />Проверить обновления Axiom2
      </button>
    {/if}
  </div>
  {#if error}<p class="problem" role="alert">{error}</p>
  {:else if repo === null}<p>Локальная сборка без канала обновлений Axiom2.</p>
  {:else if release === null}<p role="status">Установлена последняя стабильная версия Axiom2.</p>
  {:else if release}
    <p>
      Доступна версия {displayVersion(release.version)} · {Math.ceil(release.size / 1048576)} МиБ · GitHub: {repo}
    </p>
    {#if release.notes}<div class="notes">{release.notes}</div>{/if}
    {#if task === 'install'}<progress max="100" value={percent} aria-label="Загрузка Axiom2"></progress>
    {:else if confirm}
      <p>
        После проверки установщика Axiom2 закроется и запустится мастер обновления. Несохранённые черновики
        будут потеряны.{panel.count ? ` Закроются вкладки терминала (${panel.count}) и их процессы.` : ''}
      </p>
      <div class="actions">
        <button class="secondary compact" onclick={() => (confirm = false)}>Отмена</button>
        <button class="primary compact" disabled={blocked} onclick={install}>Скачать и закрыть Axiom2</button>
      </div>
    {:else}
      <button class="secondary compact" disabled={blocked} onclick={() => (confirm = true)}>
        <Download size={14} />Обновить Axiom2 до {displayVersion(release.version)}
      </button>
    {/if}
  {:else if repo}<p>Стабильные выпуски GitHub · {repo} · Проверка вручную</p>{/if}
</section>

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
  p,
  .notes {
    margin: 8px 0;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .notes {
    white-space: pre-wrap;
    max-height: 125px;
    overflow: auto;
    user-select: text;
    padding: 10px 12px;
    border-radius: 9px;
    background: var(--input);
    color: var(--sub);
  }
  progress {
    width: 100%;
    accent-color: var(--accent);
  }
</style>
