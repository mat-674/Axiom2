<script lang="ts">
  import { onMount } from 'svelte';
  let { paused = false, compact = false }: { paused?: boolean; compact?: boolean } = $props();
  let asleep = $state(document.hidden);
  onMount(() => {
    const update = () => (asleep = document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  });
</script>

<!-- One print for the entire landscape. Only the small silhouettes travel;
     the sun and the type stay on the same pixel even during a long glide. -->
<div class="summit" class:compact class:paused={paused || asleep} aria-hidden="true">
  <div class="print">
    <svg viewBox="0 0 124 48" fill="currentColor">
      <path d="M1 22Q14 19 23 25Q30 15 45 14Q33 18 25 28L22 32L20 28Q15 24 1 22Z" />
      <path d="M55 6Q65 7 70 13Q78 8 88 11Q78 11 70 18Q65 10 55 6Z" />
      <path d="M84 37Q95 32 102 37Q108 27 123 26Q110 30 104 39L102 43Q97 36 84 37Z" />
    </svg>
  </div>
</div>

<style>
  .summit {
    position: relative;
    width: 100%;
    height: min(105vw, 56cqh);
    flex: none;
    overflow: clip;
    pointer-events: none;
    color: #381831;
    mask-image: linear-gradient(transparent, black 10%, black 70%, transparent 100%);
  }
  .print {
    position: absolute;
    width: 100%;
    aspect-ratio: 1080 / 1120;
    top: 43%;
    left: 50%;
    translate: -50% -43%;
    background: url('../assets/summit.webp') center / cover no-repeat;
  }
  :global(.light) .print { background-image: url('../assets/summit-day.webp'); }
  svg {
    position: absolute;
    width: 29%;
    left: 28%;
    top: 31%;
    opacity: .9;
  }
  .summit.compact {
    position: absolute;
    inset: 0 0 0 auto;
    width: 55%;
    height: 100%;
    mask-image: linear-gradient(to right, transparent, black 69%);
  }
  .compact .print { top: 35%; translate: -50% -35%; }
  @media (prefers-reduced-motion: no-preference) {
    .summit:not(.compact) .print { animation: dawn 840ms var(--ease-out) backwards; }
    svg { animation: glide 18s ease-in-out infinite alternate; }
    .paused svg,
    :global(main[inert]) svg,
    :global(.shell:has(dialog[open])) svg { animation-play-state: paused; }
  }
  @keyframes dawn {
    from { opacity: .35; transform: scale(1.045) translateY(3%); }
  }
  @keyframes glide {
    0% { transform: translate(-24%, 16%) rotate(5deg); }
    40% { transform: translate(32%, -50%) rotate(-7deg); }
    100% { transform: translate(103%, 3%) rotate(6deg); }
  }
  @container (height < 510px) {
    .summit:not(.compact) { display: none; }
  }
  @container (width > 510px) {
    .summit:not(.compact) {
      max-width: min(105cqh, 630px);
      margin-inline: auto;
      mask-image: radial-gradient(ellipse 52% 55% at 50% 45%, black 57%, transparent 100%);
    }
  }
</style>
