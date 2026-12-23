<script lang="ts">
  import { untrack } from 'svelte';
  import { Check, LoaderCircle, RefreshCw, Signal, SignalLow, WifiOff } from '@lucide/svelte';
  import { devices as link } from '../lib/devices.svelte.ts';

  let { open }: { open: () => void } = $props();
  const peer = $derived(link.device);
  const enabled = $derived(!!link.state?.settings.enabled);
  const route = $derived(peer?.via);
  const lost = $derived(!route || link.recovering);
  const latency = $derived(peer?.ms);
  const slow = $derived(peer?.quiet || (!!latency && latency >= 300));
  let lastRoute = $state('');
  $effect(() => {
    if (route) lastRoute = route;
  });
  let extended = $state(false);
  let offline = $state(false);
  let restored = $state(false);
  let trying = $state(false);
  let interrupted = false;

  // Delay only the notice. Permissions and sending follow the real connection
  // immediately. Pongs, a new route and the subsequent sync share one timer.
  $effect(() => {
    if (lost) {
      restored = false;
      const notice = setTimeout(() => (extended = interrupted = true), 1600);
      const timeout = setTimeout(() => (offline = true), 10000);
      return () => {
        clearTimeout(notice);
        clearTimeout(timeout);
      };
    }
    extended = offline = false;
    if (interrupted && untrack(() => link.available && !link.problem)) {
      restored = true;
      interrupted = false;
      const done = setTimeout(() => (restored = false), 2200);
      return () => clearTimeout(done);
    }
    interrupted = false;
  });
  $effect(() => {
    if (!trying) return;
    const timer = setTimeout(() => (trying = false), 2400);
    return () => clearTimeout(timer);
  });
  const checking = $derived(enabled && !route && !extended && !!lastRoute);
  const label = $derived.by(() => {
    if (!enabled) return 'Сеть выкл.';
    if (checking) return lastRoute;
    if (!route) return offline ? 'Офлайн' : 'Связь…';
    return peer?.remote ? route : 'Нет прав';
  });
  const detail = $derived.by(() => {
    if (!enabled) return 'Сеть выключена';
    if (checking) return 'Проверка';
    if (!route) return offline ? 'Нет связи' : 'Подключаемся';
    if (!peer?.remote) return 'Доступ не выдан';
    if (peer.quiet) return 'Нет ответа';
    if (link.recovering) return 'Сверяем…';
    if (link.selecting || link.waiting) return 'Загрузка';
    return latency ? `${latency} мс` : 'В сети';
  });
  function retry() {
    trying = true;
    link.reconnect();
  }
</script>

<button class="status connection" class:slow={slow || lost} class:down={!enabled || !peer?.remote && !!route || offline && !route}
  title={`${peer?.name} · ${detail}`} aria-label={`Устройства · ${label} · ${detail}`} onclick={open}>
  {#if !enabled || offline && !route}<WifiOff size={16} />
  {:else if lost || link.selecting || link.waiting}<LoaderCircle class="spin" size={15} />
  {:else if slow}<SignalLow size={17} />{:else}<Signal size={17} />{/if}
  <b>{label}{#if checking || (route && peer?.remote)}<small>{detail}</small>{/if}</b>
</button>
{#if (extended && link.chat) || restored}
  <div class="notice" class:restored role="status">
    {#if restored}<Check size={16} />Связь восстановлена
    {:else}
      {#if !enabled || offline && !route}<WifiOff size={16} />{:else}<LoaderCircle class="spin" size={15} />{/if}
      <div>{!enabled ? 'Сеть выключена' : route ? 'Обновляем чат…' : offline ? 'Нет связи с устройством' : 'Восстанавливаем связь…'}</div>
      {#if !enabled}<button onclick={open}>Сеть</button>
      {:else if offline || link.problem}
        <button
          disabled={trying}
          onpointerdown={(e) => {
            if (document.activeElement?.id === 'prompt') e.preventDefault();
          }}
          onclick={retry}
        >
          <RefreshCw size={14} />{trying ? 'Пробуем…' : 'Повторить'}
        </button>
      {/if}
    {/if}
  </div>
{/if}

<style>
  .connection {
    --signal: var(--green);
    min-width: 74px;
    font-variant-numeric: tabular-nums;
  }
  .connection.slow { --signal: var(--accent); }
  .connection.down { --signal: var(--danger); }
  .connection :global(svg) { color: var(--signal); }
  b { font-size: 12px; font-weight: 600; }
  small { margin-left: 6px; font-size: 11px; font-weight: 450; }
  .notice {
    position: absolute;
    z-index: 4;
    top: calc(100% + 6px);
    left: 50%;
    translate: -50% 0;
    display: flex;
    align-items: center;
    gap: 8px;
    width: max-content;
    max-width: calc(100% - 18px);
    min-height: 38px;
    padding: 0 13px;
    border: 1px solid var(--line);
    border-radius: 16px;
    box-shadow: var(--shadow-popover);
    background: var(--raised);
    font-size: 13px;
    color: var(--fg);
    pointer-events: none;
    animation: lift 200ms var(--ease-out);
  }
  .notice :global(svg), .notice button { color: var(--accent); }
  .notice button { pointer-events: auto; min-height: 42px; padding: 0 5px; }
  .restored :global(svg) { color: var(--green); }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    .connection :global(svg) { flex-shrink: 0; }
    b { line-height: 1.15; text-align: left; }
    small { display: block; margin: 1px 0 0; }
  }
</style>
