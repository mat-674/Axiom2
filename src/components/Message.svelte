<script lang="ts">
  import {
    Brain,
    Check,
    ChevronRight,
    CircleAlert,
    Copy,
    LoaderCircle,
    Puzzle,
    Pencil,
    RotateCw,
    SquareTerminal,
  } from '@lucide/svelte';
  import { markdown, markdownBlocks } from '../lib/markdown.ts';
  import { promptText, type Row } from '../lib/messages.ts';
  import { splitFiles } from '../lib/attachments.ts';
  import { expandTool, revealRow, windUp } from '../lib/motion.ts';
  import type { SvelteSet } from 'svelte/reactivity';
  let {
    row,
    live = false,
    compact = false,
    modify,
    codeControls = false,
    retry,
    expanded,
  }: {
    row: Row;
    live?: boolean;
    compact?: boolean;
    codeControls?: boolean;
    modify?: (text: string) => Promise<boolean>;
    retry?: () => void;
    expanded?: SvelteSet<string>;
  } = $props();
  const key = $derived(`tool:${row.tool?.batch}:${row.tool?.id}`);
  const open = $derived(expanded?.has(key) ?? false);
  let editing = $state(false);
  let replacement = $state('');
  let submitting = $state(false);
  const original = $derived(
    row.attached ? row.text.replace(/\n\[Вложения на устройстве\]$/, '') : splitFiles(row.text).text,
  );
  function focusEditor(field: HTMLTextAreaElement) {
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }
  async function save() {
    if (!modify || submitting || !replacement.trim()) return;
    submitting = true;
    try {
      if (await modify(replacement)) editing = false;
    } finally {
      submitting = false;
    }
  }
  let copied = $state(false);
  let copyError = $state(false);
  let limit = $state(24000);
  const args = $derived(row.tool?.args as Record<string, unknown> | undefined);
  const summary = $derived(
    String(args?.path || args?.command || args?.query || args?.url || '').slice(0, 200),
  );
  async function copy() {
    try {
      await navigator.clipboard.writeText(promptText(row));
      copied = true;
    } catch {
      copyError = true;
    }
    setTimeout(() => {
      copied = false;
      copyError = false;
    }, 1600);
  }
</script>

{#snippet formatted()}
  {#if live}
    {#each markdownBlocks(row.text) as block}{@html block}{/each}
  {:else}
    {@html markdown(row.text, codeControls)}
  {/if}
{/snippet}

{#snippet copyButton()}
  <button class="icon copy" aria-label="Копировать" title="Копировать" onclick={copy}>
    {#if copied}<Check size={14} />{:else if copyError}<CircleAlert size={14} />{:else}<Copy size={14} />{/if}
  </button>
{/snippet}
{#if row.kind === 'user'}
  {@const prompt = splitFiles(row.text)}
  {#if editing}
    <div class="revision">
      <textarea
        use:focusEditor
        aria-label="Изменить сообщение"
        rows={Math.min(12, Math.max(3, replacement.split('\n').length))}
        bind:value={replacement}
        disabled={submitting}
        onkeydown={(e) => {
          if (e.isComposing) return;
          if (e.key === 'Escape') {
            e.stopPropagation();
            editing = false;
          }
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void save();
          }
        }}></textarea>
      <small>
        Ответы после этого сообщения будут заменены.{row.attached || prompt.files.length || row.images?.length
          ? ' Вложения сохранятся.'
          : ''}
      </small>
      <div class="line">
        <button class="secondary compact" disabled={submitting} onclick={() => (editing = false)}>
          Отмена
        </button>
        <button
          class="primary compact"
          disabled={!modify || submitting || !replacement.trim()}
          onclick={save}
        >
          Отправить
        </button>
      </div>
    </div>
  {:else}
    <div class="user">
      <span class="actions">
        {#if modify}<button
            class="icon copy"
            aria-label="Изменить сообщение"
            title="Изменить сообщение"
            onclick={() => {
              replacement = original;
              editing = true;
            }}
          >
            <Pencil size={14} />
          </button>{/if}
        {@render copyButton()}
      </span>
      <div>
        {#if row.skill}<div class="skill" class:withText={!!prompt.text}>
            <Puzzle size={14} />/skill:{row.skill}
          </div>{/if}{prompt.text}{#each prompt.files as file}<details>
            <summary>{file.name}</summary>
            <pre>{file.text}</pre>
          </details>{/each}{#if row.images}<div class="images">
            {#each row.images as src}<img {src} alt="Вложение" loading="lazy" />{/each}
          </div>{/if}
      </div>
    </div>
  {/if}
{:else if row.kind === 'thinking'}
  <div
    class="answer reasoning"
    class:preview={compact}
    role="group"
    aria-label="Размышления"
    use:revealRow={live}
  >
    <Brain size={17} />
    <div class="message md">{@render formatted()}</div>
  </div>
{:else if row.kind === 'assistant'}
  <div class="answer" use:revealRow={live}>
    <img src="/axiom.svg" alt="Axiom2" width="19" height="19" />
    <div class="message">
      <div class="md" class:partial={live}>{@render formatted()}</div>
      {#if !live}{@render copyButton()}{/if}
    </div>
  </div>
{:else if row.tool}
  <div class="fold" class:failed={row.tool.state === 'failed'}>
    <button
      class="fold-head"
      aria-expanded={open}
      onclick={(event) => {
        void expandTool(event.currentTarget);
        if (expanded && !expanded.delete(key)) expanded.add(key);
      }}
    >
      {#if row.tool.state === 'running'}<LoaderCircle class="spin" size={14} />
      {:else if row.tool.state === 'failed'}<CircleAlert size={14} />
      {:else}<SquareTerminal size={15} />{/if}
      <span>{row.tool.name}</span><code class="ellipsis">{summary}</code>
      {#if row.tool.duration !== undefined}<small>{(row.tool.duration / 1000).toFixed(2)} с</small>{/if}
      <ChevronRight class={open ? 'rotate' : ''} size={13} />
    </button>
    {#if open}
      <div class="disclosure">
        <div class="output" transition:windUp>
          {#if args}<pre class="args">{JSON.stringify(args, null, 2).slice(0, limit)}</pre>{/if}
          {#if row.text}<pre>{row.text.slice(0, limit)}</pre>
            {@render copyButton()}{/if}
          {#if row.text.length > limit || (args && JSON.stringify(args, null, 2).length > limit)}<button
              class="link"
              onclick={() => (limit += 48000)}
            >
              Показать ещё
            </button>{/if}
        </div>
      </div>
    {/if}
  </div>
{:else}
  <p class:problem={row.kind === 'error'} class="note">{row.text}</p>
  {#if retry}<button class="secondary compact retry" onclick={retry}>
      <RotateCw size={14} /> Продолжить
    </button>{/if}
{/if}

<style>
  .actions {
    display: flex;
    flex-direction: column;
  }
  .retry {
    margin: 0 0 12px 32px;
  }
  .revision {
    margin: 20px 0;
    padding: 14px;
    border-radius: var(--radius-panel);
    background: var(--bubble);
  }
  .revision textarea {
    display: block;
    width: 100%;
    padding: 8px;
    max-height: 45vh;
    resize: vertical;
    font: inherit;
    font-family: var(--chat);
    font-size: max(16px, var(--chat-size));
    line-height: 1.5;
  }
  .revision small {
    display: block;
    margin: 10px 0;
  }
  .revision .line {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  .user {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 7px;
    margin: 26px 0 22px;
  }
  .user > div,
  .message {
    font-family: var(--chat);
    font-weight: 400;
    font-size: var(--chat-size);
    overflow-wrap: anywhere;
    user-select: text;
  }
  .user > div {
    position: relative;
    background: var(--bubble);
    box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--bar-cold) 19%, transparent);
    border-radius: var(--radius-panel) var(--radius-panel) var(--radius-sm) var(--radius-panel);
    max-width: 84%;
    padding: 12px 17px;
    line-height: 1.55;
    white-space: pre-wrap;
  }
  .skill {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--accent);
    font: 500 var(--mono-size)/1.5 var(--mono);
  }
  .skill.withText {
    margin-bottom: 5px;
  }
  details {
    margin-top: 6px;
    font-size: 13px;
    white-space: normal;
  }
  summary {
    cursor: pointer;
    color: var(--sub);
  }
  details pre {
    white-space: pre-wrap;
    max-height: 220px;
    overflow: auto;
  }
  .images {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }
  .images img {
    max-width: min(100%, 220px);
    max-height: 160px;
    border-radius: var(--radius-control);
    object-fit: contain;
  }
  .copy {
    width: 24px;
    height: 24px;
    opacity: 0;
  }
  .user:hover .copy,
  .copy:focus-visible,
  .message:hover .copy,
  .output:hover .copy {
    opacity: 1;
  }
  .copy :global(.lucide-check) {
    color: var(--green);
    animation: settle var(--dur-short) var(--ease-out);
  }
  .copy :global(.lucide-circle-alert) {
    color: var(--danger);
  }
  .answer {
    display: flex;
    gap: 13px;
    margin: 13px 0;
  }
  .answer img {
    margin-top: 3px;
    object-fit: contain;
    transform: scale(1.12);
  }
  .message {
    flex: 1;
    min-width: 0;
    line-height: 1.65;
  }
  .partial :global(> p:last-child)::after {
    content: '';
    display: inline-block;
    width: 6px;
    height: 1em;
    vertical-align: middle;
    background: var(--accent);
    margin-left: 3px;
    border-radius: 1px;
  }
  .fold {
    position: relative;
    margin-left: 24px;
    color: var(--sub);
  }
  .reasoning {
    color: var(--sub);
    gap: 15px;
  }
  .reasoning :global(.lucide-brain) {
    margin-top: 2px;
    color: var(--bar-mid);
  }
  .reasoning .message {
    font-size: calc(var(--chat-size) - 1px);
    line-height: 1.55;
  }
  .reasoning.preview {
    margin: 6px 0 2px;
  }
  .reasoning.preview .message {
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    max-height: 3.1em;
  }
  .reasoning.preview .message :global(p) {
    margin: 0;
  }
  .fold-head {
    color: inherit;
    justify-content: flex-start;
    max-width: 100%;
    font-size: 12px;
    font-weight: 500;
    line-height: 1.4;
    padding: 7px 8px;
    gap: 7px;
  }
  .fold-head:hover {
    background: var(--hover);
  }
  .fold-head code {
    color: var(--muted);
    max-width: 55ch;
  }
  .fold-head[aria-expanded='true'] {
    background: var(--hover);
    color: var(--fg);
  }
  .fold-head :global(.lucide-square-terminal) {
    color: var(--bar-cold);
  }
  .fold-head :global(.lucide-chevron-right) {
    transition: transform var(--dur-short) var(--ease-out);
  }
  .fold-head :global(.rotate) {
    transform: rotate(90deg);
  }
  .failed {
    color: var(--danger);
  }
  .disclosure {
    overflow: clip;
  }
  .disclosure:has(:global([inert])) {
    position: absolute;
    inset: auto 0 auto;
    pointer-events: none;
  }
  .output {
    transform-origin: top left;
    background: var(--input);
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    max-height: 360px;
    overflow: auto;
    margin: 4px 8px 8px;
    padding: 12px 14px;
    user-select: text;
  }
  .output pre,
  .note {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    margin: 0;
    line-height: 1.6;
  }
  .output pre {
    font-size: var(--mono-size);
    font-weight: 400;
  }
  .output .args {
    border-bottom: 1px solid var(--line);
    padding-bottom: 10px;
    margin-bottom: 10px;
    color: var(--muted);
  }
  .note {
    margin: 12px 0 12px 32px;
    font-size: calc(1rem - 1px);
    user-select: text;
  }
  .md :global(p) {
    color: inherit;
    line-height: inherit;
    font-size: inherit;
    margin: 0 0 0.85em;
  }
  .md :global(pre) {
    color: var(--code);
    background: var(--side);
    border: 1px solid var(--edge);
    box-shadow: inset 2px 0 var(--bar-cold);
    border-radius: var(--radius-control) var(--radius-panel) var(--radius-panel) var(--radius-control);
    padding: 15px;
    overflow-x: auto;
    font: 400 var(--mono-size)/1.65 var(--mono);
  }
  .md :global(pre code) {
    font: inherit;
  }
  .md :global(:not(pre) > code) {
    color: var(--bar-cold);
    background: var(--side);
    padding: 2px 4px;
    border-radius: 4px;
    font-size: var(--mono-size);
  }
  .md :global(ul),
  .md :global(ol) {
    padding-left: 22px;
  }
  .md :global(h1),
  .md :global(h2),
  .md :global(h3) {
    text-wrap: balance;
    line-height: 1.4;
    margin: 1.1em 0 0.55em;
    font-family: var(--display);
    font-weight: 500;
    letter-spacing: -0.025em;
  }
  .md :global(h1) {
    font-size: 1.4em;
  }
  .md :global(h2) {
    font-size: 1.2em;
  }
  .md :global(h3) {
    font-size: 1.05em;
  }
  .reasoning .md :global(:is(h1, h2, h3, h4, h5, h6)) {
    font: 600 1em/1.5 var(--chat);
    margin: 0.8em 0 0.35em;
  }
  .md :global(blockquote) {
    margin: 12px 0;
    padding-left: 14px;
    border-left: 2px solid var(--field-edge);
    color: var(--sub);
  }
  .md :global(table) {
    display: block;
    max-width: 100%;
    overflow: auto;
    border-collapse: collapse;
    font-size: 0.93em;
  }
  .md :global(td),
  .md :global(th) {
    border: 1px solid var(--edge);
    text-align: left;
    padding: 6px 12px;
  }
  .md :global(th) {
    background: var(--side);
    font-weight: 570;
  }
  .md :global(.ref) {
    display: inline;
    font: inherit;
    color: var(--accent);
    text-align: inherit;
    overflow-wrap: anywhere;
    text-decoration: underline dotted;
    text-underline-offset: 0.16em;
  }
  .md :global(.ref:hover) {
    text-decoration-style: solid;
  }
  .md :global(> :first-child) {
    margin-top: 0;
  }
  .md :global(> :last-child) {
    margin-bottom: 3px;
  }
</style>
