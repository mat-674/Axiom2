<script lang="ts">
  import { Check, Search, Plus, Box } from '@lucide/svelte';
  import type { Chat } from '../lib/chat.svelte.ts';
  import type { LiveModel } from '../lib/types.ts';
  import Modal from './Modal.svelte';
  let { chat: ws, close, providers }: { chat: Chat; close: () => void; providers: () => void } = $props();
  let query = $state('');
  const matches = $derived(
    ws.models.filter((m) =>
      `${ws.project.workspace.providerName(m.provider)} ${m.id} ${m.name} ${m.provider}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    ),
  );
  const groups = $derived([...new Set(matches.map((m) => m.provider))]);
  function pick(model: LiveModel) {
    close();
    void ws.select(model);
  }
</script>

<Modal label="Выбор модели" {close}>
  <div class="search">
    <Search size={17} /><input
      aria-label="Поиск модели"
      placeholder="Поиск модели или провайдера"
      bind:value={query}
      onkeydown={(e) => {
        if (e.key === 'Enter' && matches.length) pick(matches[0]);
      }}
    />
  </div>
  <div class="results">
    {#each groups as id}
      <h4><Box size={13} /> {ws.project.workspace.providerName(id)}</h4>
      {#each matches.filter((m) => m.provider === id) as m}
        <button onclick={() => pick(m)} title={m.id}>
          <span class="grow ellipsis">{m.name || m.id}</span><small>
            {Math.round(m.contextWindow / 1000)}k
          </small>
          {#if m.provider === ws.model?.provider && m.id === ws.model.id}<Check size={15} />{/if}
        </button>
      {/each}
    {:else}<p>Нет доступных моделей</p>{/each}
  </div>
  <footer>
    <button
      onclick={() => {
        close();
        providers();
      }}
    >
      <Plus size={15} /> Провайдеры
    </button><button onclick={close}>Закрыть</button>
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
    justify-content: space-between;
    padding: 8px;
    border-top: 1px solid var(--line);
    color: var(--sub);
  }
  footer button:first-child {
    color: var(--accent);
  }
</style>
