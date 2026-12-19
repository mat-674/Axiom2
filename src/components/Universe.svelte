<script lang="ts">
  import { onMount } from 'svelte';
  import { flight, flock, pollen } from '../lib/flight.ts';

  let {
    light = false,
    reading = false,
    covered = false,
    setup = false,
  }: { light?: boolean; reading?: boolean; covered?: boolean; setup?: boolean } = $props();
  let root: HTMLDivElement;
  let score: ReturnType<typeof flight> | undefined = $state.raw();
  let inactive = $state(document.hidden);
  const media = matchMedia('(prefers-reduced-motion: reduce)');
  let reduced = $state(media.matches);
  $effect(() => {
    score?.hold(covered || inactive || reduced);
  });
  onMount(() => {
    const update = () => {
      inactive = document.hidden;
      reduced = media.matches;
    };
    document.addEventListener('visibilitychange', update);
    media.addEventListener('change', update);
    score = flight(root);
    return () => {
      score?.dispose();
      document.removeEventListener('visibilitychange', update);
      media.removeEventListener('change', update);
    };
  });
</script>

<div class="universe" class:light class:setup class:reading aria-hidden="true">
  <div class="landscape" bind:this={root}>
    <div class="sky"></div>
    <div class="wind stratus"></div>
    <div class="meteor"></div>
    <div class="orb">
      <div class="bloom"></div>
      <div class="sun"></div>
    </div>
    <div class="wind lines"></div>
    <div class="wind cirrus"></div>
    {#each flock as bird, i}
      {#if i < 4}
        <div class="swift far" style:--span={`${bird[3]}cqw`}><div class="strip"></div></div>
      {/if}
    {/each}
    <div class="high"></div>
    <div class="wind mist-pass"></div>
    <div class="sunwash"></div>
    <div class="pass"></div>
    <div class="wind mist-pine"></div>
    <div class="pine"></div>
    {#each flock as bird, i}
      {#if i >= 4}
        <div class="swift" style:--span={`${bird[3]}cqw`}><div class="strip"></div></div>
      {/if}
    {/each}
    <div class="haze"></div>
    {#each pollen as seed}
      <div
        class="fleck"
        style:left={`${seed.left}%`}
        style:top={`${seed.y}%`}
        style:--size={`${seed.radius}px`}
      ></div>
    {/each}
  </div>
  <div class="exposure"></div>
</div>

<style>
  .universe {
    position: absolute;
    inset: 0 0 0 var(--rail-width);
    pointer-events: none;
    z-index: -1;
    overflow: clip;
    background: var(--bg);
  }
  :global(.shell:not(:has(> .sidebar))) .universe,
  .setup {
    inset-inline-start: 0;
  }
  .landscape,
  .exposure {
    position: absolute;
    inset: 0;
  }
  .landscape {
    container-type: size;
    overflow: clip;
    isolation: isolate;
  }
  .landscape > div {
    position: absolute;
  }
  .sky,
  .high,
  .pass,
  .pine {
    inset-inline: 0;
    background-position: center;
    background-size: 100% 100%;
    background-repeat: no-repeat;
  }
  .sky {
    top: 0;
    height: 50%;
    background-image: var(--sky);
    --day: var(--sky-day);
  }
  .high {
    top: 10%;
    height: 56%;
    background-image: var(--high);
    --day: var(--high-day);
  }
  .pass {
    top: 24%;
    height: 64%;
    background-image: var(--pass);
    --day: var(--pass-day);
  }
  .pine {
    top: 38%;
    height: 62%;
    background-image: var(--pine);
    --day: var(--pine-day);
  }
  :is(.sky, .high, .pass, .pine, .lines)::before {
    content: '';
    position: absolute;
    inset: 0;
    background: inherit;
    background-image: var(--day);
    opacity: var(--day-exposure, 0);
    transition: opacity 460ms var(--ease-in-out);
  }
  .wind {
    width: 200%;
    left: 0;
    background-size: 50% 100%;
    background-position: 0 0;
    background-repeat: repeat-x;
  }
  .stratus {
    top: 2%;
    height: 31%;
    background-image: var(--stratus);
    opacity: 0.68;
  }
  .lines {
    top: 10%;
    height: 36%;
    background-image: var(--lines);
    --day: var(--lines-day);
    opacity: 0.8;
  }
  .cirrus {
    top: 9%;
    height: 25%;
    background-image: var(--cirrus);
    opacity: 0.56;
  }
  .mist-pass {
    top: 26%;
    height: 26%;
    background-image: var(--drift);
  }
  .mist-pine {
    top: 43%;
    height: 31%;
    background-image: var(--valley);
    opacity: 0.9;
  }
  .sunwash {
    left: 16%;
    width: 67%;
    top: 21%;
    height: 46%;
    background: radial-gradient(closest-side, var(--air), transparent);
  }
  .orb {
    top: 13.6%;
    left: 50%;
    width: min(23cqh, 27cqw);
    aspect-ratio: 1;
    translate: -50% 0;
  }
  .sun {
    position: absolute;
    inset: 0;
    background: var(--sun) center/100% 100%;
    border-radius: 50%;
  }
  .bloom {
    position: absolute;
    inset: -100%;
    background: radial-gradient(closest-side, var(--sunlight) 17%, transparent 84%);
  }
  .swift {
    left: 0;
    top: 0;
    width: clamp(11px, var(--span), 7.4cqh);
    aspect-ratio: 144/94;
    overflow: clip;
    translate: -50% -50%;
  }
  .strip {
    width: 3600%;
    height: 100%;
    background: var(--wings) left center/100% 100% no-repeat;
  }
  .far {
    opacity: 0.76;
  }
  .haze {
    inset: 0;
    background: radial-gradient(
      ellipse max(42cqw, 380px) 18% at 50% var(--title-axis, 44%),
      var(--mist) 6%,
      color-mix(in srgb, var(--mist) 84%, transparent) 46%,
      transparent 100%
    );
    transition: opacity 0.42s var(--ease-out);
  }
  :global(.shell:has(.intro)) .haze {
    background: radial-gradient(
      ellipse max(46cqw, 382px) 22% at 50% var(--intro-axis, 51%),
      var(--mist) 10%,
      color-mix(in srgb, var(--mist) 90%, transparent) 48%,
      transparent 100%
    );
  }
  :global(.shell:has(.intro):not(:has(.intro > h1))) .haze {
    --intro-axis: 51%;
  }
  .fleck {
    width: var(--size);
    height: calc(1.63 * var(--size));
    border-radius: 90% 10% 70% 20%;
    background: var(--ember);
    box-shadow: 0 0 6px var(--air);
    opacity: 0;
  }
  .meteor {
    top: 10.4%;
    left: 76%;
    opacity: 0;
  }
  .meteor::after {
    content: '';
    display: block;
    height: 1.6px;
    width: clamp(48px, 8cqw, 146px);
    transform-origin: left center;
    transform: rotate(-13deg);
    background: linear-gradient(to right, var(--gold), transparent);
  }
  .meteor::before {
    content: '';
    position: absolute;
    inset: -0.8px auto auto -1px;
    width: 3px;
    height: 3px;
    background: var(--gold);
    border-radius: 50%;
    box-shadow: 0 0 5px var(--sunlight);
  }
  .light .meteor {
    visibility: hidden;
  }
  .exposure {
    --edge-ink: color-mix(in srgb, var(--read-ink) var(--read-edge), transparent);
    --margin-ink: color-mix(in srgb, var(--read-ink) var(--read-page), transparent);
    --center-ink: color-mix(in srgb, var(--read-ink) var(--read-center), transparent);
    --outer: max(0px, 50% - 580px);
    --inner: max(0px, 50% - 395px);
    background: linear-gradient(
      to right,
      var(--edge-ink) var(--outer),
      var(--margin-ink) var(--inner),
      var(--center-ink) 50%,
      var(--margin-ink) calc(100% - var(--inner)),
      var(--edge-ink) calc(100% - var(--outer))
    );
    opacity: 0;
    transition: opacity 525ms cubic-bezier(0.34, 0, 0.2, 1);
  }
  .reading .exposure {
    opacity: 1;
    transition: opacity 455ms cubic-bezier(0.16, 0.76, 0.22, 1);
  }
  .reading .haze {
    opacity: 0;
  }
  .setup .orb {
    top: 3%;
    width: 90px;
  }
  .setup .haze {
    display: none;
  }
  .setup .exposure {
    opacity: 0.89;
  }
  .setup .landscape {
    opacity: 0.98;
  }
  @media (max-height: 660px) {
    .haze {
      background: radial-gradient(
        ellipse max(63cqw, 380px) 20% at 50% var(--title-axis, 45%),
        var(--mist) 14%,
        color-mix(in srgb, var(--mist) 85%, transparent) 53%,
        transparent 100%
      );
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .haze,
    .exposure {
      transition: none;
    }
  }
</style>
