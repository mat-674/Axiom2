<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { invoke, isTauri } from '@tauri-apps/api/core';
  import { ArrowDown, LoaderCircle } from '@lucide/svelte';
  import type { Chat } from '../lib/chat.svelte.ts';
  import { prepareTimeline } from '../lib/activity.ts';
  import Activity from './Activity.svelte';
  import Message from './Message.svelte';
  import type { HistoryAction } from '../lib/device-protocol.ts';
  import { errorText } from '../lib/types.ts';
  import { readThread, putAway } from '../lib/motion.ts';
  let { chat, narrow }: { chat: Chat; narrow: boolean } = $props();
  // The keyed parent can already have cleared its selection during the outro.
  const owner = untrack(() => chat);
  const view = owner.view;
  let scroll: HTMLDivElement;
  let follow = $state(view.follow);
  let height = $state(0);
  let limit = $state(view.limit);
  const settled = $derived(prepareTimeline(chat.rows, chat.rowOffset));
  const items = $derived(settled(chat.streaming));
  // While reading older messages, keep the same first rendered item even if
  // new messages arrive off-screen. A moving slice would invalidate scrollTop.
  let anchor = $state(view.first);
  const first = $derived(Math.min(follow ? Infinity : anchor, Math.max(0, items.length - limit)));
  function setTop(top: number) {
    scroll.scrollTop = top;
    // WebView can coalesce this scroll with the next swipe. Record the actual
    // (clamped) position now so a quick return to the top still counts as up.
    view.top = scroll.scrollTop;
  }
  onMount(() => {
    if (!follow) setTop(view.top);
  });
  function remember() {
    const up = scroll.scrollTop < view.top;
    view.top = scroll.scrollTop;
    view.first = anchor = first;
    view.follow = follow = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48;
    // Scroll up to fetch the next pair of pages. Keep the explicit button for
    // short pages, keyboard navigation and retries. Never fetch on mount.
    if (up && !follow && !loading && scroll.scrollTop < 80 && chat?.remote && (first || chat.earlier))
      void older();
  }
  function links(node: HTMLElement) {
    async function open(event: MouseEvent) {
      if (!(event.target instanceof Element)) return;
      const action = event.target.closest<HTMLButtonElement>('.code-bar button');
      if (action) {
        const block = action.closest('.snippet')!;
        if (action.classList.contains('wrap')) {
          action.setAttribute('aria-pressed', String(block.classList.toggle('wrapped')));
        } else {
          action.disabled = true;
          try {
            await navigator.clipboard.writeText(block.querySelector('code')!.textContent ?? '');
            action.textContent = 'Готово';
          } catch {
            action.textContent = 'Ошибка';
          }
          setTimeout(() => {
            action.disabled = false;
            action.textContent = 'Копировать';
          }, 1600);
        }
        return;
      }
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
      setTop(scroll.scrollHeight);
    }
  }
  const actionable = $derived(
    chat.historyActions && chat.ready && !chat.busy && (!chat.remote || chat.remoteControl),
  );
  async function change(action: HistoryAction) {
    try {
      await owner.historyAction(action);
      bottom();
      return true;
    } catch (e) {
      owner.error = errorText(e);
      return false;
    }
  }
  let loading = $state(false);
  async function older() {
    if (loading) return;
    const before = scroll.scrollHeight;
    const top = scroll.querySelector('.measure > :not(.previous)');
    const position = top?.getBoundingClientRect().top;
    const load = first ? undefined : chat.earlier;
    view.first = anchor = Math.max(0, first - 80);
    view.follow = follow = false;
    if (load) {
      loading = true;
      try {
        await load();
      } finally {
        loading = false;
      }
      if (!scroll?.isConnected || follow) return;
    }
    view.limit = limit = items.length - anchor;
    await tick();
    if (scroll && !follow) {
      // Stable absolute row keys keep the previous first message mounted, even
      // if the agent appends an answer while older pages are in flight.
      const shift =
        top?.isConnected && position !== undefined
          ? top.getBoundingClientRect().top - position
          : scroll.scrollHeight - before;
      setTop(scroll.scrollTop + shift);
    }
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
  out:putAway|global={() => owner.ready && !owner.rows.length && !owner.sending && !owner.running}
>
  <div class="history" bind:this={scroll} bind:clientHeight={height} onscroll={remember}>
    <div class="measure" use:links>
      {#if first || chat.earlier || loading}<button
          class="secondary previous"
          disabled={loading}
          onclick={older}
        >
          {loading
            ? 'Загружаем историю…'
            : first
              ? `Ранее · ещё ${Math.min(80, first)}`
              : 'Загрузить предыдущие сообщения'}
        </button>{/if}
      {#each items.slice(first) as item (item.key)}
        {#if item.kind === 'activity'}<Activity work={item} expanded={view.expanded} />
        {:else}
          {@const stamp = item.row.timestamp}
          {#key stamp}
            <Message
              row={item.row}
              live={item.live}
              codeControls={narrow && item.row.kind === 'assistant'}
              modify={actionable && stamp !== undefined && item.row.kind === 'user'
                ? (text) => change({ op: 'edit', timestamp: stamp, text })
                : undefined}
              retry={actionable &&
              stamp !== undefined &&
              item.row.kind === 'error' &&
              item.row === chat.rows.at(-1)
                ? () => void change({ op: 'retry', timestamp: stamp })
                : undefined}
            />
          {/key}
        {/if}
      {/each}
      {#if (chat.running || chat.sending) && !chat.streaming.length}<div class="working">
          <LoaderCircle class="spin" size={14} />{chat.phase || 'Отправка'}
        </div>{/if}
    </div>
  </div>
  {#if !follow}<button class="down secondary" aria-label="К последнему сообщению" onclick={bottom}>
      <ArrowDown size={18} />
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
