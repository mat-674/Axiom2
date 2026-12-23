<script lang="ts">
  import { fonts } from '../lib/typography.svelte.ts';

  function reset() {
    for (const font of fonts) {
      font.family = font.choices[0];
      font.size = font.defaultSize;
    }
  }
</script>

<div class="heading">
  <h4>Шрифты</h4>
  <button class="link" onclick={reset}>Сбросить шрифты</button>
</div>
{#each fonts as font (font.id)}
  <div class="font-row">
    <label for="family-{font.id}" style:font-family={font.families[font.family]}>{font.label}</label>
    <select id="family-{font.id}" bind:value={font.family}>
      {#each font.choices as family}<option value={family}>{family}</option>{/each}
    </select>
    <select aria-label="Размер: {font.label}" bind:value={font.size}>
      {#each font.sizes as size}<option value={size}>{size} px</option>{/each}
    </select>
  </div>
{/each}

<style>
  .heading,
  .font-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .heading {
    justify-content: space-between;
    margin: 24px 0 12px;
  }
  .font-row {
    margin-top: 8px;
  }
  label {
    flex: 1;
  }
  select {
    width: 166px;
    padding: 6px 9px;
  }
  select:last-child {
    width: 88px;
  }
  @media (max-width: 480px) {
    .font-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) 76px;
      gap: 5px;
    }
    label {
      overflow-wrap: anywhere;
    }
    .font-row select {
      width: 100%;
      padding: 8px 4px;
    }
  }
</style>
