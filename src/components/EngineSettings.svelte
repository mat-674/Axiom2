<script lang="ts">
  import { Channel, invoke } from '@tauri-apps/api/core';
  import { Check, Download, RefreshCw, Undo2, LockKeyhole, Terminal, LoaderCircle } from '@lucide/svelte';
  import { ws } from '../lib/workspace.svelte.ts';
  import { panel } from '../lib/terminal.svelte.ts';
  import { errorText, type Profile } from '../lib/types.ts';

  const profiles = [
    { id: 'axiom', name: 'Профиль Axiom2', icon: LockKeyhole },
    { id: 'shared', name: 'Общий с терминалом', icon: Terminal },
  ] as const;
  const engines = [
    { id: 'bundled', name: 'Встроенный Pi' },
    { id: 'system', name: 'Системный Pi' },
  ] as const;
  let pending = $state<Profile>();
  let available = $state<string | null>();
  let task = $state<'check' | 'install' | 'rollback'>();
  let message = $state('');
  let error = $state('');
  let percent = $state(0);
  const selected = $derived(ws.runtimes[ws.profile]);

  async function switchProfile() {
    if (!pending) return;
    await ws.useProfile(pending);
    pending = undefined;
  }
  async function update(action: 'check' | 'install' | 'rollback') {
    if (task || ws.busy) return;
    task = action;
    error = message = '';
    percent = 0;
    try {
      if (action === 'check') {
        available = await invoke<string | null>('check_pi_update');
        if (!available) message = 'Установлена последняя стабильная версия Pi.';
        return;
      }
      ws.changing = true;
      if (action === 'install') {
        const progress = new Channel<number>();
        progress.onmessage = (value) => (percent = value);
        await invoke('install_pi_update', { version: available, progress });
      } else {
        await invoke('rollback_pi');
      }
      available = undefined;
      await ws.readRuntimes();
      ws.setLocal(true);
      message = `Встроенный Pi ${ws.runtimes.version} готов к работе.`;
      ws.changing = false;
      if (ws.runtime === 'bundled' && ws.cwd) await ws.reload();
      if (ws.error && ws.cwd && !ws.ready) error = ws.error;
    } catch (e) {
      available = undefined;
      error = errorText(e);
    } finally {
      if (action !== 'check') ws.changing = false;
      task = undefined;
    }
  }
</script>

<h4>Движок</h4>
{#if ws.runtimes.bundled || ws.runtimes.system}
  <label>
    <input
      type="checkbox"
      checked={ws.local}
      disabled={ws.busy || !!ws.projects.length || !!panel.count}
      onchange={(e) => ws.setLocal(e.currentTarget.checked)}
    /> Запускать Pi на этом компьютере
  </label>
  {#if ws.projects.length || panel.count}<p class="info">
      Чтобы отключить локальный режим, сначала закройте проекты и терминалы.
    </p>{/if}
{/if}
<div class="options" role="group" aria-label="Движок Pi">
  {#each engines as engine}
    <button
      class:chosen={ws.runtime === engine.id}
      aria-pressed={ws.runtime === engine.id}
      disabled={ws.busy || !!task || !ws.runtimes[engine.id]}
      onclick={() => ws.runtime !== engine.id && ws.useRuntime(engine.id)}
    >
      {engine.name}
      {#if !ws.runtimes[engine.id]}<small>Недоступен</small>{:else if engine.id === 'bundled'}<small>
          {ws.runtimes.version}
        </small>{/if}
      {#if ws.runtime === engine.id}<Check size={15} />{/if}
    </button>
  {/each}
</div>
{#if panel.count}<p class="info">
    Выбор движка применяется к новым вкладкам терминала. Запущенные процессы продолжат работу со своим Pi.
  </p>{/if}
<div class="updates">
  {#if task}
    <span role="status">
      <LoaderCircle class="spin" size={14} />
      {task === 'check'
        ? 'Проверяем GitHub…'
        : task === 'install' && percent < 100
          ? `Загрузка Pi · ${percent}%`
          : 'Проверяем движок…'}
    </span>
  {:else}
    {#if available}
      <button class="primary compact" disabled={ws.busy} onclick={() => update('install')}>
        <Download size={14} />Установить Pi {available}
      </button>
    {:else}
      <button class="link" disabled={ws.busy} onclick={() => update('check')}>
        <RefreshCw size={13} />{ws.runtimes.bundled ? 'Проверить обновления Pi' : 'Найти Pi для установки'}
      </button>
    {/if}
    {#if ws.runtimes.rollback}
      <button class="link" disabled={ws.busy} onclick={() => update('rollback')}>
        <Undo2 size={14} />Вернуть Pi {ws.runtimes.rollback}
      </button>
    {/if}
  {/if}
</div>
{#if error}<p class="problem" role="alert">{error}</p>{:else}
  <p class="info" role="status">
    {message || 'Официальные выпуски GitHub · Обновляется только встроенный движок.'}
  </p>
{/if}
<h4>Профиль Pi</h4>
<div class="options" role="group" aria-label="Профиль Pi">
  {#each profiles as p}
    <button
      class:chosen={ws.profile === p.id}
      aria-pressed={ws.profile === p.id}
      disabled={ws.busy || !!task || !ws.runtimes[p.id]}
      onclick={() => (pending = ws.profile === p.id ? undefined : p.id)}
    >
      <p.icon size={15} />{p.name}{#if ws.profile === p.id}<Check size={15} />{/if}
    </button>
  {/each}
</div>
{#if pending}
  <div class="confirm">
    <p>
      {pending === 'shared'
        ? 'Будут доступны ключи, плагины и чаты терминального Pi. Изменения в этом профиле затронут терминал.'
        : 'Вернёмся в отдельный профиль Axiom2. Файлы терминального Pi останутся на месте.'}
      {ws.cwd ? 'Все проекты закроются.' : ''}
      {panel.count
        ? `Вкладок терминала: ${panel.count}. Они закроются вместе со всеми запущенными в них процессами.`
        : ''}
      {ws.hasDraft ? 'Неотправленные черновики будут потеряны.' : ''}
    </p>
    <div class="actions">
      <button class="ghost compact" onclick={() => (pending = undefined)}>Отмена</button>
      <button class="primary compact" disabled={ws.busy} onclick={switchProfile}>Сменить профиль</button>
    </div>
  </div>
{:else}
  <p>
    {ws.profile === 'axiom'
      ? 'У Axiom2 свои плагины, провайдеры, ключи и чаты. Смена движка не меняет профиль.'
      : 'Провайдеры, ключи, плагины и история общие с терминальным Pi.'}
  </p>
  <small class="path">{selected || 'Папка профиля недоступна'}</small>
{/if}

<style>
  h4 {
    margin: 23px 0 10px;
  }
  .options {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 7px;
  }
  .options button {
    min-height: 40px;
    padding: 8px;
    gap: 7px;
    border: 1px solid var(--edge);
    background: var(--input);
  }
  .options button:hover:not(:disabled) {
    border-color: var(--accent);
  }
  .options .chosen {
    background: var(--tint);
    color: var(--accent);
    border-color: var(--tint-edge);
  }
  .chosen :global(.lucide-check) {
    animation: select-in var(--dur-short) var(--ease-out);
  }
  .chosen small {
    color: inherit;
  }
  .updates,
  .updates span {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .updates {
    margin-top: 13px;
    justify-content: space-between;
    color: var(--accent);
    font-size: 12px;
  }
  p {
    margin: 9px 0;
  }
  .info {
    font-size: 12px;
  }
  .confirm {
    padding: 8px 13px 13px;
    margin-top: 8px;
    border-radius: 10px;
    background: var(--input);
  }
  .path {
    display: block;
    user-select: text;
    overflow-wrap: anywhere;
  }
</style>
