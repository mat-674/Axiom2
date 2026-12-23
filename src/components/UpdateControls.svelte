<script lang="ts">
  let {
    update,
    cancel,
    busy,
    disabled = false,
    locked = false,
    percent,
  }: {
    update: () => void;
    cancel: () => void;
    busy: boolean;
    disabled?: boolean;
    locked?: boolean;
    percent?: number;
  } = $props();
  const value = $derived(busy ? percent : 0);
</script>

<div class="update-controls">
  <div
    class="track"
    role="progressbar"
    aria-label="Обновление Axiom2"
    aria-valuemin="0"
    aria-valuemax="100"
    aria-valuenow={value}
  >
    <span class:moving={value == null} style:width={value == null ? '38%' : `${value}%`}></span>
  </div>
  <button class="secondary" disabled={locked} onclick={cancel}>Отменить</button>
  <button class="primary" disabled={busy || disabled} onclick={update}>Обновить</button>
</div>

<style>
  .update-controls {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: center;
    gap: 20px 12px;
  }
  .track {
    grid-column: 1 / -1;
    height: 6px;
    overflow: hidden;
    background: var(--line);
    border-radius: 6px;
  }
  .track span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--action);
  }
  .moving {
    animation: sweep 1s var(--ease-in-out) infinite alternate;
  }
  @keyframes sweep {
    to {
      transform: translateX(163%);
    }
  }
</style>
