<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  let {
    label,
    children,
    close,
    large = false,
  }: { label: string; children: Snippet; close: () => void; large?: boolean } = $props();
  let element: HTMLDialogElement;
  onMount(() => {
    element.showModal();
    return () => element.close();
  });
</script>

<dialog
  bind:this={element}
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
    background: var(--panel);
    color: var(--fg);
    border-radius: 18px;
    width: min(460px, 92vw);
    box-shadow: 0 28px 100px #0006;
    max-height: 92vh;
    overflow: hidden;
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
    background: #08090f80;
    backdrop-filter: blur(5px);
  }
</style>
