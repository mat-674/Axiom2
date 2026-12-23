<script module lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  // Includes nested extension questions and dialogs being dismissed. There's
  // no need to observe the whole transcript for mutations as Pi streams.
  export const dialogs = new SvelteSet<HTMLDialogElement>();
</script>

<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';
  import { portal, swipeAway } from '../lib/motion.ts';
  let {
    label,
    children,
    close,
    large = false,
    pull = false,
  }: { label: string; children: Snippet; close: () => void; large?: boolean; pull?: boolean } = $props();
  let element: HTMLDialogElement;
  const trigger = document.activeElement;
  onMount(() => {
    element.showModal();
    dialogs.add(element);
    void tick().then(() => {
      if (element.open && element.contains(document.activeElement))
        element.querySelector<HTMLElement>('aside .chosen')?.focus({ preventScroll: true });
    });
    return () => {
      dialogs.delete(element);
      element.close();
      if (trigger instanceof HTMLElement && trigger.isConnected && document.activeElement === document.body)
        trigger.focus({ preventScroll: true });
    };
  });
</script>

<dialog
  bind:this={element}
  use:swipeAway={close}
  transition:portal|global={trigger}
  class:large
  aria-label={label}
  oncancel={(event) => {
    event.preventDefault();
    close();
  }}
  onpointerdown={(event) => {
    if (event.target === element) close();
  }}
>
  <div class="surface">
    {#if pull}<button class="pull" aria-label="Свернуть панель" onclick={close}></button>{/if}
    {@render children()}
  </div>
</dialog>

<style>
  dialog {
    margin: auto;
    padding: 0;
    border: 1px solid var(--edge);
    border-block-start-color: var(--field-edge);
    background: var(--panel);
    color: var(--fg);
    border-radius: var(--radius-dialog);
    width: min(460px, 92vw);
    box-shadow: var(--shadow-popover);
    max-height: 92vh;
    overflow: hidden;
  }
  /* Release the native focus trap at dismissal, but keep the inert surface
     in the top layer until its Svelte outro has finished. */
  dialog:global([inert]) {
    display: block;
    position: fixed;
    inset: 0;
    pointer-events: none;
    transition: overlay 210ms allow-discrete;
  }
  /* Pi can open the next question before the previous outro finishes. Never
     stack two fading forms (or two backdrops) over an active dialog. */
  :global(.shell:has(dialog[open]:not([inert]))) dialog:global([inert]),
  :global(.shell:has(dialog[open]:not([inert]))) dialog:global([inert])::backdrop {
    display: none;
  }
  dialog.large {
    width: min(890px, 94vw);
  }
  .surface {
    max-height: 90vh;
    overflow: auto;
    display: flex;
    flex-direction: column;
  }
  .pull { display: none; }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    dialog .surface .pull {
      display: grid;
      place-items: center;
      min-height: 28px;
      flex: none;
      touch-action: none;
      cursor: grab;
      outline-offset: -3px;
    }
    .pull::before {
      content: '';
      width: 40px;
      height: 4px;
      border-radius: 4px;
      background: color-mix(in srgb, var(--muted) 55%, transparent);
    }
    @media (max-height: 350px) {
      dialog .surface .pull { min-height: 18px; }
    }
    dialog {
      inset-block: var(--view-top, 0px) calc(100dvh - var(--screen) - var(--view-top, 0px));
      width: min(540px, 100vw);
      max-width: none;
      margin-block: auto 0;
      max-height: calc(var(--screen) - 12px);
      border: 1px solid var(--line);
      border-bottom: none;
      border-radius: 24px 24px 0 0;
    }
    dialog:global([inert]) {
      inset-block: var(--view-top, 0px) calc(100dvh - var(--screen) - var(--view-top, 0px));
    }
    .surface {
      max-height: calc(var(--screen) - 14px);
      overscroll-behavior: contain;
    }
    dialog.large {
      width: 100%;
      max-height: var(--screen);
      border: none;
      border-radius: 0;
    }
    dialog.large .surface {
      max-height: var(--screen);
    }
  }
  dialog::backdrop {
    background: var(--shade);
    backdrop-filter: blur(6px) saturate(0.4);
    animation: negative var(--dur-short) var(--ease-out);
  }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    dialog::backdrop { backdrop-filter: none; }
  }
  dialog:global([inert])::backdrop {
    pointer-events: none;
    animation: positive 185ms var(--ease-in-out) both;
  }
</style>
