<script lang="ts">
  import { tick } from 'svelte';
  import { invoke, isTauri } from '@tauri-apps/api/core';
  import { ArrowDown, LoaderCircle } from '@lucide/svelte';
  import { ws } from '../lib/workspace.svelte.ts';
  import Message from './Message.svelte';
  import { readThread, putAway } from '../lib/motion.ts';
  let scroll: HTMLDivElement;
  let follow = $state(true);
  let height = $state(0);
  let limit = $state(80);
  function links(node: HTMLElement) {
    function open(event: MouseEvent) {
      if (!(event.target instanceof Element)) return;
      const url = event.target.closest<HTMLButtonElement>('button.ref')?.dataset.url;
      if (!url) return;
      if (isTauri()) void invoke('open_web_link', { url }).catch((e) => ws.notify(String(e)));
      else window.open(url, '_blank', 'noopener,noreferrer');
    }
    node.addEventListener('click', open);
    return { destroy: () => node.removeEventListener('click', open) };
  }
  function bottom() {
    if (scroll) {
      follow = true;
      scroll.scrollTop = scroll.scrollHeight;
    }
  }
  async function older() {
    const before = scroll.scrollHeight;
    follow = false;
    limit += 80;
    await tick();
    scroll.scrollTop += scroll.scrollHeight - before;
  }
  $effect(() => {
    const length = ws.rows.length + ws.streaming.reduce((n, r) => n + r.text.length, 0);
    if (follow && length && height) void tick().then(bottom);
  });
</script>

<div
  class="thread"
  use:readThread={ws.running || ws.sending}
  out:putAway|global={() => (ws.ready || ws.switching) && !ws.rows.length && !ws.sending && !ws.running}
>
  <div
    class="history"
    bind:this={scroll}
    bind:clientHeight={height}
    onscroll={() => (follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48)}
  >
    <div class="measure" use:links>
      {#if ws.rows.length > limit}<button class="secondary previous" onclick={older}>
          Ранее · ещё {Math.min(80, ws.rows.length - limit)}
        </button>{/if}
      {#each ws.rows.slice(-limit) as row (row.tool?.id ?? row)}<Message
          {row}
          fresh={ws.running && row.kind === 'tool'}
        />{/each}
      {#each ws.streaming as row}<Message {row} live />{/each}
      {#if (ws.running || ws.sending) && !ws.streaming.length}<div class="working">
          <LoaderCircle class="spin" size={14} />{ws.phase || 'Отправка'}
        </div>{/if}
    </div>
  </div>
  {#if !follow}<button class="down secondary" aria-label="К последнему сообщению" onclick={bottom}>
      <ArrowDown size={16} />
    </button>{/if}
</div>

<style>
  .thread {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .history {
    flex: 1;
    overflow: auto;
    min-height: 0;
    overflow-anchor: none;
    scrollbar-gutter: stable both-edges;
  }
  .measure {
    padding: 9px 0 22px;
  }
  .previous {
    margin: 10px auto;
    font-size: 12px;
  }
  .working {
    display: flex;
    gap: 9px;
    align-items: center;
    color: var(--accent);
    font-size: 12px;
    margin: 16px 0 6px 32px;
  }
  .down {
    position: absolute;
    bottom: 12px;
    left: 50%;
    border: 1px solid var(--edge);
    border-radius: 50%;
    box-shadow: var(--shadow-popover);
    background: var(--raised);
    animation: lift var(--dur-short) var(--ease-out);
    width: 33px;
    padding: 0;
    z-index: 3;
  }
</style>
