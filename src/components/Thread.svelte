<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { invoke, isTauri } from '@tauri-apps/api/core';
  import { ArrowDown, LoaderCircle } from '@lucide/svelte';
  import type { Chat } from '../lib/chat.svelte.ts';
  import { timeline } from '../lib/activity.ts';
  import Activity from './Activity.svelte';
  import Message from './Message.svelte';
  import { readThread, putAway } from '../lib/motion.ts';
  let { chat }: { chat: Chat } = $props();
  const view = untrack(() => chat.view);
  let scroll: HTMLDivElement;
  let follow = $state(view.follow);
  let height = $state(0);
  let limit = $state(view.limit);
  const items = $derived(timeline(chat.rows, chat.streaming));
  // While reading older messages, keep the same first rendered item even if
  // new messages arrive off-screen. A moving slice would invalidate scrollTop.
  let anchor = $state(view.first);
  const first = $derived(Math.min(follow ? Infinity : anchor, Math.max(0, items.length - limit)));
  onMount(() => {
    if (!follow) scroll.scrollTop = view.top;
  });
  function remember() {
    view.top = scroll.scrollTop;
    view.first = anchor = first;
    view.follow = follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48;
  }
  function links(node: HTMLElement) {
    function open(event: MouseEvent) {
      if (!(event.target instanceof Element)) return;
      const url = event.target.closest<HTMLButtonElement>('button.ref')?.dataset.url;
      if (!url) return;
      if (isTauri())
        void invoke('open_web_link', { url }).catch((e) => chat.project.workspace.notify(String(e)));
      else window.open(url, '_blank', 'noopener,noreferrer');
    }
    node.addEventListener('click', open);
    return { destroy: () => node.removeEventListener('click', open) };
  }
  function bottom() {
    if (scroll) {
      view.follow = follow = true;
      scroll.scrollTop = scroll.scrollHeight;
    }
  }
  async function older() {
    const before = scroll.scrollHeight;
    view.first = anchor = Math.max(0, first - 80);
    view.follow = follow = false;
    view.limit = limit = items.length - anchor;
    await tick();
    if (scroll) scroll.scrollTop += scroll.scrollHeight - before;
  }
  $effect(() => {
    if (follow && items.length && height)
      void tick().then(() => {
        if (follow) bottom();
      });
  });
</script>

<div
  class="thread"
  use:readThread={chat.running || chat.sending || !view.follow}
  out:putAway|global={() => chat.ready && !chat.rows.length && !chat.sending && !chat.running}
>
  <div class="history" bind:this={scroll} bind:clientHeight={height} onscroll={remember}>
    <div class="measure" use:links>
      {#if first}<button class="secondary previous" onclick={older}>
          Ранее · ещё {Math.min(80, first)}
        </button>{/if}
      {#each items.slice(first) as item (item.key)}
        {#if item.kind === 'activity'}<Activity work={item} expanded={view.expanded} />
        {:else}<Message row={item.row} live={item.live} />{/if}
      {/each}
      {#if (chat.running || chat.sending) && !chat.streaming.length}<div class="working">
          <LoaderCircle class="spin" size={14} />{chat.phase || 'Отправка'}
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
