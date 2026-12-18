<script lang="ts">
  import {
    Brain,
    Check,
    ChevronRight,
    CircleAlert,
    Copy,
    LoaderCircle,
    Puzzle,
    SquareTerminal,
  } from '@lucide/svelte';
  import { markdown, markdownBlocks } from '../lib/markdown.ts';
  import { promptText, type Row } from '../lib/messages.ts';
  import { splitFiles } from '../lib/attachments.ts';
  let { row, live = false }: { row: Row; live?: boolean } = $props();
  let expanded = $state(false);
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
    {@html markdown(row.text)}
  {/if}
{/snippet}

{#snippet copyButton()}
  <button class="icon copy" aria-label="Копировать" title="Копировать" onclick={copy}>
    {#if copied}<Check size={14} />{:else if copyError}<CircleAlert size={14} />{:else}<Copy size={14} />{/if}
  </button>
{/snippet}
{#if row.kind === 'user'}
  {@const prompt = splitFiles(row.text)}
  <div class="user">
    {@render copyButton()}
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
{:else if row.kind === 'thinking'}
  <div class="answer reasoning" role="group" aria-label="Размышления">
    <Brain size={17} />
    <div class="message md">{@render formatted()}</div>
  </div>
{:else if row.kind === 'assistant'}
  <div class="answer">
    <img src="/axiom.svg" alt="Axiom2" width="19" height="19" />
    <div class="message">
      <div class="md" class:partial={live}>{@render formatted()}</div>
      {#if !live}{@render copyButton()}{/if}
    </div>
  </div>
{:else if row.tool}
  <div class="fold" class:failed={row.tool.state === 'failed'}>
    <button class="fold-head" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
      {#if row.tool.state === 'running'}<LoaderCircle class="spin" size={14} />
      {:else if row.tool.state === 'failed'}<CircleAlert size={14} />
      {:else}<SquareTerminal size={15} />{/if}
      <span>{row.tool.name}</span><code class="ellipsis">{summary}</code>
      {#if row.tool.duration !== undefined}<small>{(row.tool.duration / 1000).toFixed(2)} с</small>{/if}
      <ChevronRight class={expanded ? 'rotate' : ''} size={13} />
    </button>
    {#if expanded}
      <div class="output">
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
    {:else if row.tool.state === 'running' && row.text}
      <div class="progress">{row.text.trimEnd().slice(-320).split('\n').slice(-3).join('\n')}</div>
    {/if}
  </div>
{:else}
  <p class:problem={row.kind === 'error'} class="note">{row.text}</p>
{/if}

<style>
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
    background: var(--bubble);
    border-radius: 16px 16px 5px 16px;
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
    border-radius: 8px;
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
  .answer {
    display: flex;
    gap: 13px;
    margin: 13px 0;
  }
  .answer img {
    margin-top: 3px;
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
    margin-left: 24px;
    color: var(--sub);
  }
  .reasoning {
    color: var(--sub);
    gap: 15px;
  }
  .reasoning :global(.lucide-brain) {
    margin-top: 2px;
    color: var(--muted);
  }
  .reasoning .message {
    font-size: calc(var(--chat-size) - 1px);
    line-height: 1.55;
  }
  .progress {
    border-left: 2px solid var(--edge);
    margin: 0 8px 10px 15px;
    padding: 2px 0 2px 14px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
    font: 400 12px/1.55 var(--chat);
    color: var(--muted);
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
  .fold-head :global(.rotate) {
    transform: rotate(90deg);
  }
  .failed {
    color: var(--danger);
  }
  .output {
    background: var(--input);
    border: 1px solid var(--line);
    border-radius: 12px;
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
    background: var(--input);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 15px;
    overflow-x: auto;
    font: 400 var(--mono-size)/1.65 var(--mono);
  }
  .md :global(:not(pre) > code) {
    background: var(--hover);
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
    border-left: 3px solid var(--accent);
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
