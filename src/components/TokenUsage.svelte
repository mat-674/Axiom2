<script lang="ts">
  import { ChevronDown, CircleGauge } from '@lucide/svelte';
  import type { Transcript } from '../lib/messages.ts';
  import type { Stats, TokenCounts } from '../lib/types.ts';

  let {
    usage,
    stats,
    compact = false,
  }: { usage: Transcript['usage']; stats: Stats; compact?: boolean } = $props();
  const context = $derived(stats.contextUsage);
  const number = (n?: number | null) => n?.toLocaleString('ru') ?? '—';
  const total = (label: string, value: number) => `${label} · ${number(value)} ток.`;
  function breakdown(tokens: TokenCounts, cost?: number) {
    return [
      `Вход без кэша: ${number(tokens.input)}`,
      `Выход: ${number(tokens.output)}`,
      `Из кэша: ${number(tokens.cacheRead)}`,
      `В кэш: ${number(tokens.cacheWrite)}`,
      cost ? `Стоимость: $${cost.toFixed(4)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
</script>

{#if compact}
  <details>
    <summary>
      <span class="ellipsis">
        {usage
          ? total(usage.live ? 'Сейчас' : 'Запрос', usage.totalTokens)
          : total('За чат', stats.tokens?.total ?? 0)}
      </span>
      {#if context?.percent != null}<span class="context">
          <CircleGauge size={13} />Контекст {Math.round(context.percent)}%
        </span>{/if}
      <ChevronDown size={14} />
    </summary>
    {@render breakdownView()}
  </details>
{:else}
  {@render breakdownView()}
{/if}

{#snippet breakdownView()}
  <div class="tokens">
    {#if usage}
      <span class="total" title={breakdown(usage, usage.cost?.total)}>
        {total(usage.live ? 'Сейчас' : 'Запрос', usage.totalTokens)}
      </span>
      <span title="Вход без кэша">Вход {number(usage.input)}</span>
      <span>
        Выход {number(usage.output)}{usage.reasoning
          ? ` (из них на размышления ${number(usage.reasoning)})`
          : ''}
      </span>
      {#if usage.cacheRead}<span>Из кэша {number(usage.cacheRead)}</span>{/if}
      {#if usage.cacheWrite}<span>В кэш {number(usage.cacheWrite)}</span>{/if}
    {/if}
    {#if stats.tokens?.total}
      <span class="total" title={breakdown(stats.tokens, stats.cost)}>
        {total('За чат', stats.tokens.total)}
      </span>
      {#if stats.cost && stats.cost > 0}<span title="Оценка Pi по тарифу модели">
          ${stats.cost.toFixed(4)}
        </span>{/if}
    {/if}
    {#if context?.percent != null}
      <span class="context" title={`Контекст: ${number(context.tokens)} / ${number(context.contextWindow)}`}>
        <CircleGauge size={13} />Контекст {Math.round(context.percent)}%
      </span>
    {/if}
  </div>
{/snippet}

<style>
  summary {
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 10px;
    min-height: 26px;
    cursor: pointer;
    white-space: nowrap;
  }
  details[open] summary :global(.lucide-chevron-down) {
    transform: rotate(180deg);
  }
  details .tokens {
    max-height: 18cqh;
    overflow-y: auto;
    padding-bottom: 5px;
  }
  .tokens {
    display: flex;
    justify-content: center;
    align-items: center;
    flex-wrap: wrap;
    font-variant-numeric: tabular-nums;
    gap: 2px 12px;
    user-select: text;
  }
  .total {
    color: var(--fg);
    font-weight: 500;
  }
  .context {
    display: flex;
    align-items: center;
    gap: 5px;
  }
</style>
