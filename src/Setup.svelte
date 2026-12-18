<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { displayVersion } from './lib/types.ts';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { open } from '@tauri-apps/plugin-dialog';
  import {
    ArrowRight,
    Check,
    FolderOpen,
    HardDrive,
    Minus,
    Monitor,
    RotateCcw,
    ShieldCheck,
    Trash2,
    UserRound,
    UsersRound,
    X,
  } from '@lucide/svelte';
  import Signature from './components/Signature.svelte';

  type Copy = {
    machine: boolean;
    path: string;
    version: string;
    action: 'upgrade' | 'repair' | 'newer' | 'unknown';
    removable: boolean;
  };
  type Info = { version: string; sizeMb: number; userPath: string; machinePath: string; copies: Copy[] };
  const win = getCurrentWindow();
  let info = $state<Info>();
  let machine = $state(false);
  let path = $state('');
  let desktop = $state(false);
  let step = $state<'choose' | 'install' | 'confirm' | 'remove' | 'done'>('choose');
  let error = $state('');
  let warning = $state('');
  let free = $state<number>();
  let busy = $derived(step === 'install' || step === 'remove');
  let selected = $derived(info?.copies.find((copy) => copy.machine === machine));
  let blocked = $derived(
    selected?.action === 'newer' || selected?.action === 'unknown' || info?.copies.length === 2,
  );
  let defaultPath = $derived((machine ? info?.machinePath : info?.userPath) ?? '');
  let target = $derived({ path, machine, repair: !!selected });
  let action = $derived(
    !selected ? 'Установить' : selected.action === 'upgrade' ? 'Обновить' : 'Восстановить',
  );

  function select(all: boolean) {
    machine = all;
    path = selected?.path ?? defaultPath;
    error = '';
  }
  async function refresh() {
    try {
      info = await invoke<Info>('setup_info');
      select(info.copies[0]?.machine ?? false);
    } catch (e) {
      error = String(e);
    }
  }
  onMount(() => {
    void refresh();
  });
  $effect(() => {
    const args = target;
    free = undefined;
    warning = '';
    if (!info || step !== 'choose' || blocked) return;
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const mb = await invoke<number>('setup_check', args);
        if (!stale) free = mb;
      } catch (e) {
        if (!stale) warning = String(e);
      }
    }, 140);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  });
  async function browse() {
    error = '';
    try {
      const folder = await open({ directory: true, title: 'Папка установки Axiom2', defaultPath: path });
      if (folder) path = folder;
    } catch (e) {
      error = String(e);
    }
  }
  async function submit() {
    if (busy) return;
    error = '';
    try {
      if (step === 'done') {
        await invoke('setup_launch');
        await win.close();
      } else if (step === 'confirm' && selected?.removable) {
        step = 'remove';
        await invoke('setup_remove', { path, machine, version: selected.version });
        desktop = false;
        await refresh();
        step = 'choose';
      } else if (step === 'choose' && free != null && !blocked) {
        step = 'install';
        await invoke('setup_install', { ...target, desktop });
        step = 'done';
      }
    } catch (e) {
      if (step !== 'done') step = 'choose';
      error = String(e);
    }
  }
  function cancel() {
    if (step === 'confirm') step = 'choose';
    else if (!busy) void win.close();
  }
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape') cancel();
  }}
/>
<div class="shell wizard">
  <header data-tauri-drag-region>
    <span><Monitor size={14} /> Windows x64</span>
    <button class="icon" aria-label="Свернуть" onclick={() => win.minimize()}><Minus size={17} /></button>
    <button class="icon danger" aria-label="Закрыть" disabled={busy} onclick={() => win.close()}>
      <X size={17} />
    </button>
  </header>
  <section class:large={step !== 'choose'}>
    <div class="hero" data-tauri-drag-region><Signature /></div>
    {#if step === 'choose'}
      <h1>{selected ? 'Axiom' : 'Установка Axiom'}<sup>2</sup>{selected ? ' уже установлен' : ''}</h1>
      {#if info}
        <p class="subtitle">
          {#if selected}Версия {displayVersion(selected.version) || 'неизвестна'} · {machine
              ? 'Для всех пользователей'
              : 'Только для меня'}
          {:else}Версия {displayVersion(info.version)} <span>·</span> Встроенный Pi{/if}
        </p>
        <div class="options">
          {#if !selected || info.copies.length === 2}
            <div class="scopes" role="group" aria-label="Для кого установить">
              {#each [false, true] as all}
                <button
                  class:chosen={machine === all}
                  aria-pressed={machine === all}
                  onclick={() => select(all)}
                >
                  {#if all}<UsersRound size={20} />{:else}<UserRound size={20} />{/if}
                  <span>
                    {all ? 'Для всех пользователей' : 'Только для меня'}
                    <small>{all ? 'Нужны права администратора' : 'Без прав администратора'}</small>
                  </span>
                  <i></i>
                </button>
              {/each}
            </div>
          {/if}
          {#if selected}
            <p class="notice" class:blocked>
              {#if info.copies.length === 2}Найдены две установки. Выберите, какую удалить перед продолжением.
              {:else if selected.action === 'newer'}Установлена более новая версия. Понижение до {displayVersion(
                  info.version,
                )}
                недоступно.
              {:else if selected.action === 'unknown'}Не удалось проверить эту установку. Удалите её через
                «Установленные приложения» в Windows.
              {:else}{selected.action === 'upgrade'
                  ? `Обновим приложение до ${displayVersion(info.version)}`
                  : 'Заново установим файлы приложения'} в этой папке. Настройки и история Pi сохранятся.{/if}
            </p>
          {/if}
          <div class="location">
            <label for="destination">Папка установки</label>
            {#if !selected && path !== defaultPath}
              <button class="link" onclick={() => select(machine)}>
                <RotateCcw size={12} />По умолчанию
              </button>
            {/if}
          </div>
          <div class="field">
            <input
              id="destination"
              title={path}
              bind:value={path}
              readonly={!!selected}
              spellcheck="false"
              oninput={() => (error = '')}
            />
            {#if !selected}<button class="secondary" onclick={browse}>
                <FolderOpen size={16} />Обзор…
              </button>{/if}
          </div>
          {#if selected && !blocked}
            <small class="hint">Для смены папки или режима сначала удалите приложение.</small>
          {:else if !blocked}
            <small class="hint">
              <HardDrive size={14} />Нужно {info.sizeMb} МБ
              {#if free != null}<span>·</span>Свободно {(free / 1024).toLocaleString('ru-RU', {
                  maximumFractionDigits: 1,
                })} ГБ{/if}
            </small>
          {/if}
          {#if !blocked}
            <label class="shortcut">
              <input type="checkbox" bind:checked={desktop} />Создать ярлык на рабочем столе
            </label>
          {/if}
        </div>
      {/if}
    {:else if step === 'confirm'}
      <h1>Удалить Axiom<sup>2</sup>?</h1>
      <p class="explanation">
        Приложение, встроенный Pi и ярлыки будут удалены.<br />Проекты, настройки, ключи и история сессий
        сохранятся.
      </p>
      <div class="destination">{path}</div>
    {:else if step === 'done'}
      <h1>Всё готово</h1>
      <p class="explanation">
        Axiom<sup>2</sup>
        {displayVersion(info?.version ?? '')} установлен {machine
          ? 'для всех пользователей'
          : 'для вашей учётной записи'}.
      </p>
      <div class="destination"><Check size={17} />{path}</div>
    {:else}
      <h1>{step === 'remove' ? 'Удаляем' : selected ? 'Обновляем' : 'Устанавливаем'} Axiom<sup>2</sup></h1>
      <p class="explanation">
        {machine ? 'Если Windows запросит разрешение, подтвердите действие.' : 'Это займёт несколько секунд.'}
      </p>
      <div class="progress" role="progressbar" aria-label="Выполнение операции"></div>
    {/if}
    {#if error || warning}
      <div role="alert" class="problem">
        {error || warning}
        {#if error && step === 'choose'}<button class="link" onclick={refresh}>Обновить сведения</button>{/if}
      </div>
    {/if}
  </section>
  <footer>
    {#if step === 'choose' && selected?.removable}
      <button
        class="ghost remove"
        onclick={() => {
          error = '';
          step = 'confirm';
        }}
      >
        <Trash2 size={15} />Удалить…
      </button>
    {/if}
    {#if !busy}
      <button class="ghost" onclick={cancel}>
        {step === 'done' ? 'Закрыть' : step === 'confirm' ? 'Назад' : 'Отмена'}
      </button>
      {#if !blocked || step === 'confirm'}
        <button
          class="primary"
          class:destructive={step === 'confirm'}
          disabled={step === 'choose' && free == null}
          onclick={submit}
        >
          {#if machine && step !== 'done'}<ShieldCheck size={17} />{/if}
          {step === 'done' ? 'Запустить Axiom2' : step === 'confirm' ? 'Удалить' : action}
          {#if step !== 'confirm'}<ArrowRight size={17} />{/if}
        </button>
      {/if}
    {/if}
  </footer>
</div>

<style>
  :global(:root) {
    --ui: 'IBM Plex Sans Variable', 'Segoe UI', sans-serif;
    --display: 'Unbounded Variable', var(--ui);
    --ui-size: 14px;
    --display-size: 23px;
  }
  .wizard {
    flex-direction: column;
    border: 1px solid var(--line);
  }
  header,
  header span,
  .hint,
  .shortcut,
  .location,
  .field,
  footer,
  .destination {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header {
    flex: 0 0 38px;
    padding: 2px 6px 0 18px;
    gap: 3px;
    z-index: 1;
  }
  header span {
    margin-right: auto;
    font-size: 12px;
    color: var(--muted);
    pointer-events: none;
  }
  section {
    position: relative;
    flex: 1;
    overflow: hidden auto;
    padding: 0 38px 15px;
  }
  .hero {
    display: grid;
    place-items: center;
    margin: 8px -38px 0;
    height: 74px;
  }
  .hero :global(.signature) {
    height: 74px;
    --glow: #897bff1d;
  }
  .hero :global(.signature::before) {
    inset: -8px 0 -8px;
  }
  .hero :global(.signature svg) {
    height: 86px;
    top: -6px;
  }
  .hero :global(.signature img) {
    width: 54px;
    height: 54px;
  }
  .large {
    padding-top: 60px;
  }
  .large .hero {
    margin-bottom: 20px;
  }
  .large .hero :global(.signature img) {
    width: 74px;
    height: 74px;
  }
  .large .hero :global(.signature svg) {
    height: 146px;
    top: -35px;
  }
  h1,
  .subtitle,
  .explanation {
    text-align: center;
  }
  h1 {
    margin-top: 4px;
  }
  sup {
    vertical-align: top;
    font-size: 65%;
    color: var(--accent);
    margin-left: 1px;
  }
  .subtitle {
    margin-top: 3px;
    font-size: 13px;
  }
  .subtitle span {
    margin: 0 5px;
  }
  .options {
    position: relative;
    margin-top: 20px;
  }
  .scopes {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 12px;
  }
  .scopes button,
  .notice {
    border: 1px solid var(--line);
    background: var(--side);
    border-radius: 12px;
    padding: 14px;
  }
  .scopes button {
    justify-content: start;
    gap: 12px;
    text-align: left;
    font-weight: 560;
  }
  .scopes button:hover {
    border-color: var(--edge);
  }
  .scopes :global(svg) {
    color: var(--sub);
  }
  .scopes small {
    display: block;
    font-size: 12px;
    font-weight: 400;
    color: var(--sub);
    margin-top: 3px;
  }
  .scopes i {
    margin-left: auto;
    height: 15px;
    width: 15px;
    border-radius: 50%;
    border: 1px solid var(--muted);
  }
  .scopes .chosen {
    background: var(--tint);
    border-color: var(--accent);
  }
  .chosen :global(svg) {
    color: var(--accent);
  }
  .chosen i {
    border: 4px solid var(--accent);
  }
  .notice {
    font-size: 13.5px;
    padding: 12px 15px;
    margin-top: 10px;
  }
  .notice.blocked {
    color: var(--fg);
  }
  .location {
    margin: 20px 0 7px;
    justify-content: space-between;
    font-weight: 530;
  }
  .field input,
  .field button {
    height: 40px;
    font-size: 13.5px;
  }
  .field input[readonly] {
    color: var(--sub);
  }
  .hint {
    margin-top: 7px;
    color: var(--sub);
    font-size: 12px;
  }
  .shortcut {
    margin-top: 16px;
    width: fit-content;
    font-size: 13.5px;
    cursor: pointer;
  }
  input[type='checkbox'] {
    accent-color: var(--accent);
    width: 16px;
    height: 16px;
    margin: 0;
    cursor: pointer;
  }
  .problem {
    margin-top: 10px;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .problem button {
    margin-left: auto;
    flex-shrink: 0;
  }
  .explanation {
    margin-top: 14px;
  }
  .destination {
    justify-content: center;
    font-size: 13px;
    color: var(--sub);
    user-select: text;
    overflow-wrap: anywhere;
    margin: 22px 0;
  }
  .destination :global(svg) {
    color: var(--green);
  }
  .progress {
    height: 4px;
    background: var(--line);
    border-radius: 4px;
    overflow: hidden;
    width: 62%;
    margin: 32px auto;
  }
  .progress::before {
    content: '';
    display: block;
    height: 100%;
    width: 40%;
    background: var(--accent);
    border-radius: inherit;
    animation: move 1.3s ease-in-out infinite alternate;
  }
  @keyframes move {
    to {
      transform: translateX(150%);
    }
  }
  footer {
    justify-content: end;
    border-top: 1px solid var(--line);
    padding: 0 36px;
    flex: 0 0 76px;
  }
  .primary {
    height: 40px;
    padding-inline: 20px;
    gap: 12px;
  }
  .ghost {
    color: var(--sub);
  }
  .remove {
    margin-right: auto;
    color: var(--danger);
  }
  .destructive {
    background: var(--danger);
  }
</style>
