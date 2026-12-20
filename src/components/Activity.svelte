<script lang="ts">
  import { ChevronRight, CircleAlert, LoaderCircle, SquareTerminal } from '@lucide/svelte';
  import { batchLabel, type Activity, type Batch } from '../lib/activity.ts';
  import type { SvelteSet } from 'svelte/reactivity';
  import Message from './Message.svelte';

  let { work, expanded }: { work: Activity; expanded: SvelteSet<string> } = $props();
  const open = $derived(expanded.has(work.key));
  const visible = $derived(
    work.steps.filter((step) => open || step === work.latest || step === work.lastBatch),
  );
  const hiddenFailures = $derived(
    work.failures - (work.lastBatch?.calls.filter((c) => c.tool?.state === 'failed').length ?? 0),
  );
  const multiple = $derived(work.steps.length > Number(!!work.latest) + Number(!!work.lastBatch));
  function toggle(key: string) {
    if (!expanded.delete(key)) expanded.add(key);
  }
</script>

{#snippet batch(step: Batch)}
  {#if step.calls.length === 1}
    <Message row={step.calls[0]} {expanded} />
  {:else}
    {@const running = step.calls.some((c) => c.tool?.state === 'running')}
    {@const failures = step.calls.filter((c) => c.tool?.state === 'failed').length}
    {@const label = batchLabel(step.calls)}
    <div class="batch">
      <button
        class="batch-toggle"
        class:failed={!!failures}
        title={label}
        aria-expanded={expanded.has(step.key)}
        onclick={() => toggle(step.key)}
      >
        {#if running}<LoaderCircle class="spin" size={14} />
        {:else if failures}<CircleAlert size={14} />{:else}<SquareTerminal size={15} />{/if}
        <span class="ellipsis">{label}</span>
        {#if failures}<span>Ошибок: {failures}</span>{/if}
        <ChevronRight size={13} />
      </button>
      {#if expanded.has(step.key)}
        <div class="calls">
          {#each step.calls as row (row.tool?.id)}<Message {row} {expanded} />{/each}
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

<div class="activity" class:open>
  {#if multiple || work.latest}
    <button
      class="toggle"
      aria-expanded={open}
      aria-label={open ? 'Свернуть ход работы' : 'Раскрыть ход работы'}
      title={open ? 'Свернуть ход работы' : 'Раскрыть ход работы'}
      onclick={() => toggle(work.key)}
    >
      <ChevronRight size={15} />
      {#if !open && hiddenFailures}<span class="failed"><CircleAlert size={13} />{hiddenFailures}</span>{/if}
    </button>
  {/if}
  {#each visible as step (step.key)}
    {#if step.kind === 'thought'}<Message row={step.row} live={step.live} compact={!open} />
    {:else}{@render batch(step)}{/if}
  {/each}
</div>

<style>
  .activity {
    position: relative;
    margin: 10px 0;
  }
  .toggle,
  .batch-toggle {
    color: var(--sub);
    font-size: 12px;
    font-weight: 500;
    gap: 7px;
    line-height: 1.4;
  }
  .toggle {
    position: absolute;
    top: 0;
    right: 0;
    padding: 5px;
    height: 26px;
    z-index: 1;
  }
  .toggle:hover,
  .batch-toggle:hover {
    color: var(--fg);
    background: var(--hover);
  }
  button :global(.lucide-chevron-right) {
    transition: transform var(--dur-short) var(--ease-out);
  }
  button[aria-expanded='true'] :global(.lucide-chevron-right) {
    transform: rotate(90deg);
  }
  .activity:has(.toggle) > :global(.reasoning),
  .toggle + :global(.fold),
  .toggle + .batch {
    padding-right: 58px;
  }
  .batch {
    margin-left: 24px;
  }
  .batch-toggle {
    max-width: 100%;
    padding: 7px 8px;
  }
  .batch-toggle :global(.lucide-square-terminal) {
    color: var(--bar-cold);
  }
  .calls {
    margin-left: 15px;
    border-left: 1px solid var(--edge);
  }
  .calls :global(.fold) {
    margin-left: 6px;
  }
  .failed {
    color: var(--danger);
    display: inline-flex;
    gap: 4px;
    align-items: center;
  }
</style>
