<script lang="ts">
  import { Check, Search, Plus, Box, X } from '@lucide/svelte';
  import type { Chat } from '../lib/chat.svelte.ts';
  import type { LiveModel } from '../lib/types.ts';
  import Modal from './Modal.svelte';
  let { chat: ws, close, providers, offline }: { chat: Chat; close: () => void; providers: () => void; offline: boolean } = $props();
  let query = $state('');
  let search: HTMLInputElement;
  const term = $derived(query.trim().toLowerCase());
  const catalog = $derived(ws.models.map((model) => ({
    model,
    text: `${ws.project.workspace.providerName(model.provider)} ${model.id} ${model.name} ${model.provider}`.toLowerCase(),
  })));
  const matches = $derived(term ? catalog.filter((entry) => entry.text.includes(term)) : catalog);
  let page = $state(1);
  const limit = $derived(ws.project.workspace.runtimes.android ? page * 60 : matches.length);
  const groups = $derived.by(() => {
    const result = new Map<string, LiveModel[]>();
    for (const { model } of matches.slice(0, limit)) {
      const group = result.get(model.provider);
      if (group) group.push(model);
      else result.set(model.provider, [model]);
    }
    return [...result];
  });
  function pick(model: LiveModel) {
    if (offline || ws.busy) return;
    close();
    void ws.select(model);
  }
</script>

<Modal label="Выбор модели" {close} pull>
  <div class="search">
    <Search size={17} /><input
      aria-label="Поиск модели"
      placeholder="Поиск модели или провайдера"
      bind:this={search}
      bind:value={query}
      autocapitalize="off"
      spellcheck="false"
      oninput={() => (page = 1)}
      onkeydown={(e) => {
        if (!e.isComposing && e.key === 'Enter' && matches.length) pick(matches[0].model);
      }}
    />
    {#if query}
      <button class="icon" aria-label="Очистить поиск" onpointerdown={(e) => e.preventDefault()}
        onclick={() => { query = ''; search.focus({ preventScroll: true }); }}><X size={17} /></button>
    {/if}
  </div>
  <div class="results">
    {#each groups as [id, models]}
      <h4><Box size={13} /> {ws.project.workspace.providerName(id)}</h4>
      {#each models as m}
        <button disabled={offline || ws.busy} onclick={() => pick(m)} title={m.id}>
          <span class="grow ellipsis">{m.name || m.id}</span><small>
            {Math.round(m.contextWindow / 1000)}k
          </small>
          {#if m.provider === ws.model?.provider && m.id === ws.model.id}<Check size={15} />{/if}
        </button>
      {/each}
    {:else}<p role="status">{term ? 'Ничего не найдено' : 'Нет доступных моделей'}</p>{/each}
    {#if matches.length > limit}
      <button class="link" onclick={() => page++}>Ещё модели · осталось {matches.length - limit}</button>
    {/if}
  </div>
  <footer>
    {#if ws.remote}
      <small>{offline ? 'Нет связи' : 'Модели устройства'}</small>
    {:else}
      <button onclick={() => { close(); providers(); }}><Plus size={15} /> Провайдеры</button>
    {/if}
    <button onclick={close}>Закрыть</button>
  </footer>
</Modal>

<style>
  .search {
    display: flex;
    align-items: center;
    padding: 8px 18px;
    border-bottom: 1px solid var(--field-edge);
    color: var(--sub);
  }
  .search input {
    border: none;
    background: none;
    box-shadow: none;
    outline-color: transparent;
  }
  .search:focus-within {
    box-shadow: inset 0 -2px var(--color-focus);
    color: var(--accent);
  }
  .results {
    max-height: 53vh;
    overflow: auto;
    padding: 6px 9px 14px;
  }
  h4 {
    display: flex;
    gap: 6px;
    align-items: center;
    margin: 14px 10px 6px;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  p {
    padding: 18px;
  }
  button {
    font-weight: 450;
    justify-content: flex-start;
    padding: 9px 11px;
    text-align: left;
  }
  button:hover {
    background: var(--hover);
  }
  .results button {
    width: 100%;
  }
  .results button:has(:global(.lucide-check)) {
    background: var(--tint);
    color: var(--accent);
  }
  .results button :global(svg) {
    color: var(--accent);
  }
  footer {
    display: flex;
    align-items: center;
    padding-inline-start: 16px;
    justify-content: space-between;
    padding: 8px;
    border-top: 1px solid var(--line);
    color: var(--sub);
  }
  footer button:first-child {
    color: var(--accent);
  }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    .search { padding: 0 17px 6px; border-bottom-color: var(--line); }
    .results { max-height: min(58vh, 550px); min-height: 64px; overscroll-behavior: contain; }
    h4, .results small { font-size: 13px; }
    .results button { font-size: 15px; padding-block: 13px; }
    footer { padding: 4px 12px; font-size: 14px; }
  }
</style>
