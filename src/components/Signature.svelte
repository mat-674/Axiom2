<script lang="ts">
  // Two overlapping sheets, tapered to a common line at the centre.
  const waves = Array.from({ length: 34 }, (_, i) => {
    const t = i / 33;
    return `M0 ${76 + 30 * t} C115 ${180 - 160 * t} 171 ${-87 + 313 * t} 308 ${68 + 29 * t} S460 ${74 + 20 * t} 520 ${88 + 8 * t} C645 ${103 - 69 * t} 695 ${-133 + 291 * t} 839 ${64 + 48 * t} S976 ${42 + 45 * t} 1040 ${89 - 35 * t}`;
  });
</script>

<div class="signature" aria-hidden="true">
  <svg viewBox="0 0 1040 182" preserveAspectRatio="none">
    <defs>
      <linearGradient id="trace">
        <stop stop-color="currentColor" stop-opacity="0" /><stop
          offset=".2"
          stop-color="currentColor"
          stop-opacity=".42"
        /><stop offset=".44" stop-color="currentColor" stop-opacity=".09" /><stop
          offset=".5"
          stop-color="currentColor"
          stop-opacity="0"
        /><stop offset=".73" stop-color="currentColor" stop-opacity=".44" /><stop
          offset="1"
          stop-color="currentColor"
          stop-opacity="0"
        />
      </linearGradient>
    </defs>
    {#each waves as d}<path {d} fill="none" stroke="url(#trace)" stroke-width=".74" />{/each}
  </svg>
  <img src="/axiom.svg" alt="" />
</div>

<style>
  .signature {
    display: grid;
    place-items: center;
    position: relative;
    height: 112px;
    width: 100%;
    isolation: isolate;
    color: var(--wave);
    pointer-events: none;
  }
  svg {
    position: absolute;
    width: 110%;
    height: 160px;
    top: -20px;
    opacity: 0.82;
    overflow: visible;
    z-index: -1;
  }
  .signature:before {
    content: '';
    position: absolute;
    inset: -170px -10px;
    background: radial-gradient(closest-side, var(--glow), transparent);
    z-index: -2;
  }
  img {
    width: 72px;
    height: 72px;
    filter: drop-shadow(0 5px 25px #8877ff2e);
  }
</style>
