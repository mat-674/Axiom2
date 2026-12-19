<script lang="ts">
  import { Ellipsis, FolderMinus, Trash2 } from '@lucide/svelte';
  import type { Snippet } from 'svelte';
  import { ws } from '../lib/workspace.svelte.ts';
  import { basename, type Session } from '../lib/types.ts';
  import Modal from './Modal.svelte';

  // A path is a recent folder, a session is persisted by Pi, null is an unsent draft.
  type Item = string | Session | null;
  let {
    item,
    onclick,
    onremove,
    children,
  }: {
    item: Item;
    onclick: () => void;
    onremove?: () => void;
    children: Snippet;
  } = $props();
  const folder = $derived(typeof item === 'string');
  const active = $derived(typeof item === 'string' ? item === ws.cwd : !item || item.file === ws.file);
  const title = $derived(typeof item === 'string' ? item : item?.title || 'Черновик');
  const label = $derived(folder ? 'Убрать проект из списка' : item ? 'Удалить чат' : 'Удалить черновик');
  const blocked = $derived(ws.busy || (folder ? ws.indexing === item : !ws.ready));
  let pending = $state.raw<Item | undefined>();

  function open(event: Event) {
    event.preventDefault();
    if (!blocked) pending = item;
  }
  function confirm() {
    const target = pending;
    pending = undefined;
    if (blocked || target === undefined) return;
    if (typeof target === 'string') {
      onremove?.();
      void ws.removeProject(target);
    } else if (target) {
      void ws.deleteChat(target);
    } else {
      ws.draft = '';
      ws.attachments = [];
      document.getElementById('prompt')?.focus();
    }
  }
</script>

<div class="sidebar-row">
  <button
    class:folder
    class:chat={!folder}
    class:active={folder && active}
    class:current={!folder && active}
    {title}
    {onclick}
    disabled={ws.busy && !(folder && active)}
    oncontextmenu={open}
    onkeydown={(e) => {
      if (e.key === 'Delete') open(e);
    }}
  >
    {@render children()}
  </button>
  <button
    class="more icon"
    aria-haspopup="dialog"
    aria-label={`${label}: ${folder ? basename(title) : title}`}
    title={blocked
      ? ws.indexing === item
        ? 'Дождитесь окончания индексации'
        : 'Дождитесь завершения работы Pi'
      : label}
    disabled={blocked}
    onclick={open}
    oncontextmenu={open}
  >
    <Ellipsis size={16} />
  </button>
</div>

{#if pending !== undefined}
  <Modal {label} close={() => (pending = undefined)}>
    <div class="remove">
      <h2>{label}?</h2>
      {#if typeof pending === 'string'}
        <div class="target">{pending}</div>
        <p>Папка на диске и история чатов сохранятся. Чтобы вернуть проект, откройте папку снова.</p>
        {#if pending === ws.cwd && ws.hasDraft}<p class="warning">
            Неотправленный черновик будет потерян.
          </p>{/if}
      {:else if pending}
        <div class="target">
          {pending.title}<small>{ws.profileName} · {new Date(pending.modified).toLocaleString('ru')}</small>
        </div>
        <p>Сообщения, ветки и черновик этого чата будут удалены безвозвратно. Файлы проекта не изменятся.</p>
        {#if ws.profile === 'shared'}<p class="warning">Чат исчезнет и из истории терминального Pi.</p>{/if}
      {:else}
        <p>Неотправленный текст и вложения будут убраны из чата. Сохранённые чаты останутся на месте.</p>
      {/if}
      <div class="actions">
        <button class="secondary" onclick={() => (pending = undefined)}>Отмена</button>
        {#if typeof pending === 'string'}
          <button class="primary" disabled={blocked} onclick={confirm}>
            <FolderMinus size={15} />Убрать из списка
          </button>
        {:else}
          <button class="primary destructive" disabled={blocked} onclick={confirm}>
            <Trash2 size={15} />{label}
          </button>
        {/if}
      </div>
    </div>
  </Modal>
{/if}

<style>
  .sidebar-row {
    position: relative;
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .sidebar-row > button:first-child {
    padding-right: 33px;
  }
  .more {
    position: absolute;
    right: 3px;
    width: 25px;
    height: 24px;
    border-radius: 6px;
  }
  .sidebar-row:hover .more,
  .more:focus-visible {
    color: var(--fg);
  }
  .more:not(:disabled):hover {
    background: color-mix(in srgb, var(--fg) 10%, transparent);
  }
  .remove {
    padding: 24px;
    display: grid;
    gap: 14px;
    overflow-wrap: anywhere;
  }
  .remove p {
    font-size: 1rem;
    color: var(--sub);
  }
  .target {
    min-width: 0;
    background: var(--input);
    border: 1px solid var(--line);
    border-radius: 9px;
    padding: 12px;
    line-height: 1.55;
    user-select: text;
    white-space: pre-wrap;
    max-height: 30vh;
    overflow: auto;
  }
  .target small {
    display: block;
    margin-top: 5px;
  }
  .remove .warning {
    color: var(--danger);
  }
  .actions {
    margin-top: 5px;
    flex-wrap: wrap;
  }
  .destructive {
    color: var(--danger-ink);
    background: var(--danger-fill);
  }
  .destructive:not(:disabled):hover {
    background: color-mix(in oklab, var(--danger-fill), var(--color-accent-ink) 8%);
  }
</style>
