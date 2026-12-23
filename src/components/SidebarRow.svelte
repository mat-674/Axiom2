<script lang="ts">
  import {
    Check,
    CircleAlert,
    Ellipsis,
    FolderMinus,
    LoaderCircle,
    MessageCircleQuestion,
    Trash2,
  } from '@lucide/svelte';
  import type { Snippet } from 'svelte';
  import { ws, type Entry, type Project } from '../lib/workspace.svelte.ts';
  import { basename } from '../lib/types.ts';
  import Modal from './Modal.svelte';
  import ProjectActions from './ProjectActions.svelte';
  import { devices as link, finished, transferProgress } from '../lib/devices.svelte.ts';

  let {
    path,
    project,
    entry,
    onclick,
    onremove,
    manage,
    children,
  }: {
    path: string;
    project?: Project;
    entry?: Entry;
    onclick: () => void;
    onremove?: () => void;
    manage?: () => void;
    children: Snippet;
  } = $props();
  const folder = $derived(!entry);
  const active = $derived(entry ? entry.chat === ws.active : path === ws.cwd);
  const title = $derived(entry?.title ?? path);
  const label = $derived(
    folder ? 'Убрать проект из списка' : entry?.session ? 'Удалить чат' : 'Удалить черновик',
  );
  const indicator = $derived(entry ? entry.chat?.indicator : !project?.expanded && project?.indicator);
  const blocked = $derived(
    ws.changing ||
      (folder
        ? project?.busy || ws.indexing === path
        : !!project?.removing || entry?.chat?.busy || (!entry?.session && !entry?.chat?.blank)),
  );
  // Hold the exact revision the user saw, even when another chat finishes and refreshes the list.
  let pending = $state.raw<Entry | string>();
  let actions = $state(false);
  const transfer = $derived(folder && link.transfers.find((t) => t.project === path && !finished(t)));
  function open(event: Event) {
    event.preventDefault();
    if (folder && event.type !== 'keydown') actions = true;
    else if (!blocked) pending = entry ?? path;
  }
  function confirm() {
    const target = pending;
    pending = undefined;
    if (blocked || !target) return;
    if (typeof target === 'string') {
      onremove?.();
      void ws.removeProject(target);
    } else if (project) {
      void ws.deleteChat(project, target);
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
    disabled={ws.changing || !!(!entry?.chat && entry?.session && project?.removing === entry.session.file)}
    oncontextmenu={open}
    onkeydown={(e) => {
      if (e.key === 'Delete') open(e);
    }}
  >
    {@render children()}
    {#if transfer}<small class="sending" title={transfer.status}>{transfer.size ? `${transferProgress(transfer)}%` : '…'}</small>{/if}
    {#if indicator}
      <span
        class="activity"
        class:failed={indicator === 'error'}
        class:done={indicator === 'done'}
        data-state={indicator}
        aria-hidden="true"
        title={indicator === 'waiting'
          ? 'Нужен ответ'
          : indicator === 'running'
            ? 'Pi работает'
            : indicator === 'error'
              ? 'Ошибка'
              : 'Ответ готов'}
      >
        {#if indicator === 'waiting'}<MessageCircleQuestion size={15} />
        {:else if indicator === 'running'}<LoaderCircle class="spin" size={13} />
        {:else if indicator === 'error'}<CircleAlert size={14} />
        {:else}<Check size={14} />{/if}
      </span>
    {/if}
  </button>
  {#if folder || entry?.session || entry?.chat?.blank}
    <button
      class="more icon"
      aria-haspopup="dialog"
      aria-label={folder ? `Действия проекта: ${basename(title)}` : `${label}: ${title}`}
      title={folder ? 'Действия проекта' : blocked
        ? ws.indexing === path
          ? 'Дождитесь окончания индексации'
          : 'Дождитесь завершения работы Pi'
        : label}
      disabled={!folder && blocked}
      onclick={open}
      oncontextmenu={open}
    >
      <Ellipsis size={16} />
    </button>
  {/if}
</div>

{#if actions && folder}
  <ProjectActions {path} {project} blocked={!!blocked} close={() => (actions = false)}
    manage={() => { actions = false; manage?.(); }}
    remove={() => { actions = false; pending = path; }} />
{/if}
{#if pending !== undefined}
  <Modal {label} close={() => (pending = undefined)}>
    <div class="remove">
      <h2>{label}?</h2>
      {#if typeof pending === 'string'}
        <div class="target">{pending}</div>
        <p>Папка на диске и история чатов сохранятся. Чтобы вернуть проект, откройте папку снова.</p>
        {#if project?.hasDraft}<p class="warning">Неотправленный черновик будет потерян.</p>{/if}
      {:else if pending.session}
        <div class="target">
          {pending.title}<small>
            {ws.profileName} · {new Date(pending.session.modified).toLocaleString('ru')}
          </small>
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
  .sending { color: var(--rail-accent); font-variant-numeric: tabular-nums; }
  .activity {
    display: inline-flex;
    color: var(--rail-accent);
  }
  .activity.failed {
    color: var(--danger);
  }
  .activity.done {
    color: var(--green);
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
    gap: 8px;
    justify-content: flex-end;
  }
  .destructive {
    color: var(--danger-ink);
    background: var(--danger-fill);
  }
  .destructive:not(:disabled):hover {
    background: color-mix(in oklab, var(--danger-fill), var(--color-accent-ink) 8%);
  }
</style>
