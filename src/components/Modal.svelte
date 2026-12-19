<script module lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  // Includes nested extension questions and dialogs being dismissed. There's
  // no need to observe the whole transcript for mutations as Pi streams.
  export const dialogs = new SvelteSet<HTMLDialogElement>();
</script>

<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';
  import { portal } from '../lib/motion.ts';
  let {
    label,
    children,
    close,
    large = false,
  }: { label: string; children: Snippet; close: () => void; large?: boolean } = $props();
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
  <div class="surface">{@render children()}</div>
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
  dialog::backdrop {
    background: var(--shade);
    backdrop-filter: blur(6px) saturate(0.4);
    animation: negative var(--dur-short) var(--ease-out);
  }
  dialog:global([inert])::backdrop {
    pointer-events: none;
    animation: positive 185ms var(--ease-in-out) both;
  }
</style>
