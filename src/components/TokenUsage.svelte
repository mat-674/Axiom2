<script lang="ts">
  import type { Stats, Usage } from '../lib/types.ts';

  let { usage, stats, live = false }: { usage?: Usage; stats?: Stats; live?: boolean } = $props();
  const tokens = $derived(usage ?? stats?.tokens);
  const total = $derived(usage?.totalTokens ?? stats?.tokens?.total);
  const cost = $derived(usage?.cost?.total ?? stats?.cost);
  const number = (n?: number) => n?.toLocaleString('ru') ?? '—';
</script>

{#if tokens && total}
  <div class="tokens" class:session={!!stats}>
    <span>{stats ? 'За чат' : live ? 'Сейчас' : 'Запрос'} · {number(total)} ток.</span>
    <span title="Вход без кэша">Вход {number(tokens.input)}</span>
    <span>
      Выход {number(tokens.output)}{usage?.reasoning
        ? ` (из них на размышления ${number(usage.reasoning)})`
        : ''}
    </span>
    {#if tokens.cacheRead}<span>Из кэша {number(tokens.cacheRead)}</span>{/if}
    {#if tokens.cacheWrite}<span>В кэш {number(tokens.cacheWrite)}</span>{/if}
    {#if cost && cost > 0}<span title="Оценка Pi по тарифу модели">${cost.toFixed(4)}</span>{/if}
  </div>
{/if}

<style>
  .tokens {
    display: flex;
    flex-wrap: wrap;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--muted);
    margin: 4px 0 14px 32px;
    line-height: 1.5;
    gap: 2px 12px;
    user-select: text;
  }
  .tokens span:first-child {
    color: var(--sub);
    font-weight: 500;
  }
  .session {
    margin: 6px 12px 0;
    justify-content: center;
  }
</style>
