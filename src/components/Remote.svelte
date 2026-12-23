<script lang="ts">
  import {
    ChevronDown,
    ChevronRight,
    FolderOpen,
    FolderPlus,
    Plus,
    LoaderCircle,
    RotateCw,
    X,
  } from '@lucide/svelte';
  import { errorText } from '../lib/types.ts';
  import { SvelteMap } from 'svelte/reactivity';
  import ChatMark from './ChatMark.svelte';
  import { devices as link } from '../lib/devices.svelte.ts';
  let { query, closeRail }: { query: string; closeRail: () => void } = $props();
  const device = $derived(link.device);
  let adding = $state(false);
  let busy = $state(false);
  let path = $state('');
  let error = $state('');
  async function add() {
    if (!path.trim() || busy) return;
    busy = true;
    error = '';
    try {
      const id = await link.addFolder(path.trim());
      expanded.set(id, true);
      path = '';
      adding = false;
    } catch (e) {
      error = errorText(e);
    } finally {
      busy = false;
    }
  }
  const expanded = new SvelteMap<string, boolean>();
  const visible = new SvelteMap<string, number>();
  const term = $derived(query.trim().toLowerCase());
  const projects = $derived(
    !term ? link.list : link.list
      .map((p) =>
        p.name.toLowerCase().includes(term)
          ? p
          : {
              ...p,
              chats: p.chats.filter((c) => c.title.toLowerCase().includes(term)),
            },
      )
      .filter((p) => p.chats.length || p.name.toLowerCase().includes(term)),
  );
</script>

<div class="section-title">
  <span class="grow">{term ? `Найдено проектов: ${projects.length}` : `Проекты · ${link.list.length}`}</span>
  {#if link.grant}
    <button class="icon" aria-label="Обновить чаты" disabled={!device?.via || link.selecting} onclick={() => link.refresh()}>
      {#if link.indexing || link.waiting}<LoaderCircle class="spin" size={15} />{:else}<RotateCw
          size={15}
        />{/if}
    </button>
    {#if link.folders && !term}
      <button
        class="icon"
        aria-label="Добавить проект на устройстве"
        aria-expanded={adding}
        onclick={() => (adding = !adding)}
      >
        {#if adding}<X size={15} />{:else}<FolderPlus size={15} />Открыть{/if}
      </button>
    {/if}
  {/if}
</div>
{#if adding && link.folders && !term}
  <form
    onsubmit={(e) => {
      e.preventDefault();
      void add();
    }}
  >
    <label>
      {link.folders === 'windows' ? 'Путь к папке на ПК' : 'Имя папки в /work/projects'}
      <input
        bind:value={path}
        autocapitalize="off"
        spellcheck="false"
        maxlength="4096"
        placeholder={link.folders === 'windows' ? 'D:\\git\\project' : 'my-project'}
      />
    </label>
    <button class="secondary compact" disabled={!path.trim() || busy || !link.available}>
      {busy ? 'Проверяем…' : 'Открыть проект'}
    </button>
    {#if error}<p class="problem" role="alert">{error}</p>{/if}
  </form>
{/if}
{#if link.problem}<p class="peer-empty" role="alert">{link.problem}</p>{/if}
{#if link.limited}<p class="peer-empty">
    Для всех проектов на другом устройстве нажмите «Разрешить все проекты».
  </p>{/if}
{#each projects as project, i (project.id)}
  {@const open =
    !!term || (expanded.get(project.id) ?? (project === link.project || (!link.project && i === 0)))}
  {@const count = Math.max(
    visible.get(project.id) ?? 40,
    open && link.chatId ? project.chats.findIndex((c) => c.id === link.chatId) + 1 : 0,
  )}
  <div class="peer-project">
    <button
      class="folder grow"
      aria-expanded={open}
      disabled={!!term}
      onclick={() => expanded.set(project.id, !open)}
    >
      {#if open}<ChevronDown size={13} />{:else}<ChevronRight size={13} />{/if}
      <FolderOpen size={15} /><span class="ellipsis grow">{project.name}</span>
      <small>{project.chats.length}</small>
    </button>
    {#if link.grant >= 2}
      <button
        class="icon"
        disabled={!link.available}
        aria-label="Новый чат в проекте"
        title={`Новый чат · ${project.name}`}
        onclick={() => {
          expanded.set(project.id, true);
          closeRail();
          void link.open(project.id, undefined, undefined, true);
        }}
      >
        <Plus size={16} />
      </button>
    {/if}
  </div>
  {#if open}
    <div class="tree">
      {#each project.chats.slice(0, count) as entry}
        <button
          class="peer-chat"
          class:chosen={entry.id === link.chatId}
          disabled={!link.available}
          onclick={() => {
            expanded.set(project.id, true);
            closeRail();
            void link.open(project.id, entry.id, entry.file);
          }}
        >
          <ChatMark state={entry.indicator} size={15} />
          <span class="ellipsis">{entry.title}</span>
        </button>
      {:else}
        <p class="peer-empty">{link.indexing ? 'Ищем чаты…' : 'Нет чатов'}</p>
      {/each}
      {#if project.chats.length > count}
        <button class="link compact" onclick={() => visible.set(project.id, count + 40)}>
          Ещё {Math.min(40, project.chats.length - count)} чатов
        </button>
      {/if}
    </div>
  {/if}
{:else}
  <p class="peer-empty">
    {link.waiting || link.indexing
      ? 'Получаем список…'
      : term
        ? 'Ничего не найдено'
        : 'Нет доступных проектов'}
  </p>
{/each}

<style>
  .section-title .icon {
    width: auto;
    padding-inline: 5px;
  }
  form,
  label {
    display: grid;
    gap: 7px;
    min-width: 0;
    font-size: 13px;
    color: var(--rail-ink);
    overflow-wrap: anywhere;
  }
  form {
    padding: 8px;
  }
  form input {
    min-width: 0;
  }
  form button {
    min-height: 38px;
  }
  .peer-project,
  .folder,
  .peer-chat {
    display: flex;
    align-items: center;
    gap: 8px;
    justify-content: flex-start;
    width: 100%;
    min-height: 36px;
    color: var(--rail-ink);
    text-align: left;
  }
  .folder,
  .peer-chat {
    padding: 7px 10px;
    min-width: 0;
  }
  .folder:disabled {
    opacity: 1;
    cursor: default;
  }
  .folder small {
    color: var(--rail-muted);
  }
  .peer-chat {
    font-size: 13px;
    color: var(--rail-sub);
  }
  .peer-chat:hover,
  .folder:not(:disabled):hover,
  .chosen {
    background: var(--rail-hover);
    color: var(--rail-ink);
  }
</style>
