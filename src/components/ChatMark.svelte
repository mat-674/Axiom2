<script lang="ts">
  import { Check, CircleAlert, LoaderCircle, MessageCircleQuestion, MessageSquare } from '@lucide/svelte';
  let { state, size = 17 }: { state?: string; size?: number } = $props();
</script>

{#if state === 'running'}<LoaderCircle class="spin" {size} aria-label="Pi работает" />
{:else if state === 'waiting'}<MessageCircleQuestion {size} aria-label="Нужен ответ" />
{:else if state === 'error'}<CircleAlert {size} color="var(--danger)" aria-label="Ошибка" />
{:else if state === 'done'}<Check {size} color="var(--green)" aria-label="Ответ готов" />
{:else}<MessageSquare {size} />{/if}
