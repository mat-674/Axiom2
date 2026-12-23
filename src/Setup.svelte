<script lang="ts">
  import { onMount } from 'svelte';
  import { selection } from './lib/motion.ts';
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
  import Universe from './components/Universe.svelte';
  import Update from './Update.svelte';

  type Copy = {
    machine: boolean;
    path: string;
    version: string;
    action: 'upgrade' | 'repair' | 'newer' | 'unknown';
    removable: boolean;
    present: boolean;
    client: boolean;
  };
  type Info = {
    version: string;
    sizeMb: number;
    userPath: string;
    machinePath: string;
    maintenance: boolean;
    copies: Copy[];
  };
  const win = getCurrentWindow();
  let info = $state<Info>();
  let machine = $state(false);
  let path = $state('');
  let desktop = $state(false);
  let withPi = $state(true);
  let step = $state<'choose' | 'install' | 'confirm' | 'remove' | 'done'>('choose');
  let error = $state('');
  let warning = $state('');
  let free = $state<number>();
  let updating = $state(false);
  let busy = $derived(updating || step === 'install' || step === 'remove');
  let only = $derived(info?.copies.length === 1 ? info.copies[0] : undefined);
  let folder = $derived(path.replace(/\\+$/, ''));
  let selected = $derived(
    info?.copies.find(
      (copy) => (only || copy.machine === machine) && copy.path.toLowerCase() === folder.toLowerCase(),
    ),
  );
  let previous = $derived(selected ?? only);
  let blocked = $derived(
    selected?.action === 'newer' || selected?.action === 'unknown' || info?.copies.length === 2,
  );
  let compact = $derived(step === 'choose' && !!selected?.present && !blocked && !info?.maintenance);
  let locked = $derived(!!info?.maintenance && !!selected);
  let defaultPath = $derived((machine ? info?.machinePath : info?.userPath) ?? '');
  // Use the registered spelling and scope for an exact match, never a partial input path.
  let target = $derived({
    path: selected?.path ?? folder,
    machine: selected?.machine ?? machine,
    repair: !!selected,
  });
  let action = $derived(
    !selected ? 'Установить' : selected.action === 'upgrade' ? 'Обновить' : 'Восстановить',
  );

  function select(all: boolean, copy?: Copy) {
    machine = all;
    path = copy?.path ?? defaultPath;
    if (copy && !compact) withPi = !copy.client;
    error = '';
  }
  function selectScope(all: boolean) {
    const copies = info?.copies;
    if (copies?.length === 2)
      select(
        all,
        copies.find((copy) => copy.machine === all),
      );
    else if (!path || path === defaultPath) select(all);
    else {
      // A custom destination chosen via Browse also survives a scope change.
      machine = all;
      error = '';
    }
  }
  async function refresh(keepPath = false) {
    try {
      info = await invoke<Info>('setup_info');
      if (!keepPath) select(info.copies[0]?.machine ?? false, info.copies[0]);
    } catch (e) {
      error = String(e);
    }
  }
  onMount(() => {
    void refresh();
  });
  $effect(() => {
    if (info) void invoke('setup_layout', { compact }).catch((e) => (error = String(e)));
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
      } else if (step === 'confirm' && previous?.removable) {
        step = 'remove';
        const { path, machine, version } = previous;
        await invoke('setup_remove', { path, machine, version });
        if (selected) desktop = false;
        await refresh(!selected);
        step = 'choose';
      } else if (step === 'choose' && free != null && !blocked && !compact) {
        step = 'install';
        await invoke('setup_install', { ...target, desktop, client: !withPi });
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
    if (e.key === 'Escape' && !compact) cancel();
  }}
/>
<div class="shell wizard" class:updater={compact} data-tauri-drag-region>
  {#if !compact}
    <Universe setup />
    <header data-tauri-drag-region>
      <span><Monitor size={14} /> Windows x64</span>
      <button class="icon" aria-label="Свернуть" onclick={() => win.minimize()}><Minus size={17} /></button>
      <button class="icon danger" aria-label="Закрыть" disabled={busy} onclick={() => win.close()}>
        <X size={17} />
      </button>
    </header>
  {/if}
  <section class:large={step !== 'choose'} data-tauri-drag-region>
    {#if !compact}<div class="hero" data-tauri-drag-region><Signature /></div>{/if}
    {#if step === 'choose'}
      {#if !compact && info}
        <h1>{selected ? 'Axiom' : 'Установка Axiom'}<sup>2</sup>{selected ? ' уже установлен' : ''}</h1>
        <p class="subtitle">
          {#if selected}Версия {displayVersion(selected.version) || 'неизвестна'} <span>/</span>
            {selected.machine ? 'Для всех пользователей' : 'Только для меня'}
          {:else}Версия {displayVersion(info.version)} <span>/</span>
            {withPi ? 'Встроенный Pi' : 'Только клиент'}{/if}
        </p>
      {/if}
      {#if info}
        <div class="options" data-tauri-drag-region>
          {#if !selected || info.copies.length === 2}
            <div class="scopes" role="group" aria-label="Для кого установить" use:selection={machine}>
              {#each [false, true] as all}
                <button
                  class:chosen={machine === all}
                  aria-pressed={machine === all}
                  onclick={() => selectScope(all)}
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
          {#if selected && !compact}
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
          <div class="location" data-tauri-drag-region>
            <label for="destination">Папка установки</label>
            {#if !selected && only}
              <button class="link" onclick={() => only && select(only.machine, only)}>
                <RotateCcw size={12} />К установленной копии
              </button>
            {:else if !selected && path !== defaultPath}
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
              readonly={locked}
              disabled={updating}
              spellcheck="false"
              oninput={() => (error = '')}
            />
            {#if !locked}<button class="secondary" disabled={updating} onclick={browse}>
                <FolderOpen size={16} />Обзор…
              </button>{/if}
          </div>
          {#if compact && selected}
            <Update copy={selected} bind:busy={updating} disabled={free == null} />
          {:else if locked && !blocked}
            <small class="hint">Для смены папки или режима сначала удалите приложение.</small>
          {:else if !blocked}
            <small class="hint">
              <HardDrive size={14} />Нужно {info.sizeMb} МБ
              {#if free != null}<span>/</span>Свободно {(free / 1024).toLocaleString('ru-RU', {
                  maximumFractionDigits: 1,
                })} ГБ{/if}
            </small>
          {/if}
          {#if !blocked && !compact}
            <label class="shortcut">
              <input type="checkbox" bind:checked={withPi} />Установить локальный Pi · без него доступен
              удалённый клиент
            </label>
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
      <div class="destination">{previous?.path}</div>
    {:else if step === 'done'}
      <h1>Всё готово</h1>
      <p class="explanation">
        Axiom<sup>2</sup>
        {displayVersion(info?.version ?? '')} установлен {target.machine
          ? 'для всех пользователей'
          : 'для вашей учётной записи'}.
      </p>
      <div class="destination"><Check size={17} />{target.path}</div>
    {:else}
      <h1>{step === 'remove' ? 'Удаляем' : selected ? 'Обновляем' : 'Устанавливаем'} Axiom<sup>2</sup></h1>
      <p class="explanation">
        {(step === 'remove' ? previous?.machine : target.machine)
          ? 'Если Windows запросит разрешение, подтвердите действие.'
          : 'Это займёт несколько секунд.'}
      </p>
      <div class="progress" role="progressbar" aria-label="Выполнение операции"></div>
    {/if}
    {#if error || warning}
      <div role="alert" class="problem">
        {error || warning}
        {#if error && step === 'choose'}<button class="link" onclick={() => refresh()}>
            Обновить сведения
          </button>{/if}
      </div>
    {/if}
  </section>
  {#if !compact}
    <footer>
      {#if step === 'choose' && previous?.removable}
        <button
          class="ghost remove"
          onclick={() => {
            error = '';
            step = 'confirm';
          }}
        >
          <Trash2 size={15} />{selected ? 'Удалить…' : 'Удалить прежнюю копию…'}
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
            {#if (step === 'confirm' ? previous?.machine : target.machine) && step !== 'done'}<ShieldCheck
                size={17}
              />{/if}
            {step === 'done' ? 'Запустить Axiom2' : step === 'confirm' ? 'Удалить' : action}
            {#if step !== 'confirm'}<ArrowRight size={17} />{/if}
          </button>
        {/if}
      {/if}
    </footer>
  {/if}
</div>

<style>
  :global(:root) {
    --ui-size: 14px;
    --display-size: 23px;
  }
  .wizard {
    flex-direction: column;
    border: 1px solid var(--edge);
    border-top-color: var(--plate-edge);
  }
  .updater {
    background: var(--panel);
    justify-content: center;
  }
  .updater section {
    flex: 0 1 auto;
    padding: 14px 23px;
  }
  .updater .options {
    margin: 0;
    animation: none;
  }
  .updater .location {
    margin-top: 0;
  }
  .updater .problem {
    padding: 0;
    background: none;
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
  .large {
    padding-top: 60px;
  }
  .large .hero {
    margin-bottom: 20px;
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
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .scopes button,
  .notice {
    border: 1px solid var(--line);
    background: var(--side);
    border-radius: var(--radius-panel);
    padding: 14px;
  }
  .scopes button {
    justify-content: start;
    gap: 12px;
    text-align: left;
    font-weight: 560;
    white-space: normal;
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
    border-color: var(--tint-edge);
  }
  .chosen :global(svg) {
    color: var(--accent);
  }
  .chosen i {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 3px var(--accent);
    animation: appear var(--dur-micro) var(--ease-out);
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
  .field input:not(:focus) {
    text-overflow: ellipsis;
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
    animation: move 1.3s var(--ease-in-out) infinite alternate;
  }
  @keyframes move {
    to {
      transform: translateX(150%);
    }
  }
  footer {
    justify-content: end;
    border-top: 1px solid var(--line);
    background: var(--side);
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
    background: var(--danger-fill);
    color: var(--danger-ink);
  }
  .destructive:hover {
    background: color-mix(in oklab, var(--danger-fill), var(--color-accent-ink) 8%);
  }
</style>
