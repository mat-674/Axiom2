<script lang="ts">
  import type { Chat } from '../lib/chat.svelte.ts';
  import type { Dialog } from '../lib/types.ts';
  import Modal from './Modal.svelte';
  import { onMount } from 'svelte';
  let { chat: ws, question }: { chat: Chat; question: Dialog } = $props();
  let value = $state('');
  onMount(() => {
    value = question.prefill || '';
  });
  const cancel = () => ws.answer(question.id, { cancelled: true });
</script>

<Modal label="Запрос расширения" close={cancel}>
  <form
    class="question"
    onsubmit={(e) => {
      e.preventDefault();
      ws.answer(question.id, question.method === 'confirm' ? { confirmed: true } : { value });
    }}
  >
    <h2><small>Запрос расширения</small>{question.title || 'Pi'}</h2>
    {#if question.message}<p>{question.message}</p>{/if}
    {#if question.method === 'select'}
      {#each question.options ?? [] as option}
        <button type="button" class="secondary" onclick={() => ws.answer(question.id, { value: option })}>
          {option}
        </button>
      {/each}
    {:else if question.method === 'input'}
      <input bind:value placeholder={question.placeholder} aria-label="Ответ" />
    {:else if question.method === 'editor'}
      <textarea rows="7" bind:value aria-label="Ответ"></textarea>
    {/if}
    <div class="actions">
      <button type="button" class="secondary" onclick={cancel}>Отмена</button>
      {#if question.method !== 'select'}<button class="primary">
          {question.method === 'confirm' ? 'Подтвердить' : 'Отправить'}
        </button>{/if}
    </div>
  </form>
</Modal>

<style>
  .question {
    display: grid;
    gap: 12px;
    padding: 24px;
    overflow-wrap: anywhere;
  }
  h2 small {
    display: block;
    font: 500 1rem/1.3 var(--ui);
    letter-spacing: normal;
    margin-bottom: 12px;
  }
  .question > button {
    white-space: normal;
  }
  p {
    white-space: pre-wrap;
  }
</style>
