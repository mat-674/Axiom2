<script lang="ts">
  import { onMount } from 'svelte';
  let slot: HTMLDivElement;
  onMount(() => {
    const area = slot.closest('.workspace');
    const shell = area?.closest<HTMLElement>('.shell');
    const title = slot.parentElement?.querySelector('h1');
    if (!area || !shell || !title) return;
    // Only the quiet patch behind type follows a multiline draft. Never restart
    // or reposition the sun or the birds as text wraps or the terminal opens.
    const fit = () => {
      if (!title.offsetParent || !title.offsetHeight) return;
      const y = title.offsetParent.getBoundingClientRect().top + title.offsetTop + title.offsetHeight / 2;
      shell.style.setProperty('--title-axis', `${y}px`);
      shell.style.setProperty('--intro-axis', `${y + 21}px`);
    };
    fit();
    const observer = new ResizeObserver(fit);
    for (const node of [area, title, slot, ...area.querySelectorAll('.dock,.footnote,.intro,.conversation')])
      observer.observe(node);
    // Retain the last exposure axis until the haze has left the reading area.
    return () => observer.disconnect();
  });
</script>

<div class="signature" bind:this={slot} aria-hidden="true"></div>

<style>
  .signature {
    height: 112px;
    flex: none;
    width: 100%;
    pointer-events: none;
  }
  :global(.wizard) .signature {
    height: 74px;
  }
  @media (max-height: 660px) {
    :global(.empty) .signature {
      height: 82px;
    }
  }
</style>
