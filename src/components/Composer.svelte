<script lang="ts">
  import {
    ArrowUp,
    Square,
    ChevronDown,
    Box,
    Brain,
    Slash,
    ListPlus,
    LoaderCircle,
    CornerDownLeft,
    CircleGauge,
    Paperclip,
    FileText,
    X,
  } from '@lucide/svelte';
  import { onMount, tick } from 'svelte';
  import ModelPicker from './ModelPicker.svelte';
  import TokenUsage from './TokenUsage.svelte';
  import { ws } from '../lib/workspace.svelte.ts';
  import { imageUrl } from '../lib/attachments.ts';
  import { levelName } from '../lib/models.ts';
  let { providers }: { providers: () => void } = $props();
  let input: HTMLTextAreaElement;
  let files: HTMLInputElement;
  let dragging = $state(false);
  let picker = $state(false);
  let selected = $state(0);
  let slashClosed = $state(false);
  let mode = $state<'steer' | 'followUp'>('steer');
  const slash = $derived(
    !slashClosed && /^\/[^\s]*$/.test(ws.draft)
      ? ws.commands.filter((c) => c.name.toLowerCase().includes(ws.draft.slice(1).toLowerCase())).slice(0, 7)
      : [],
  );
  const context = $derived(ws.stats.contextUsage);
  const disabled = $derived(!ws.ready || ws.connecting || ws.changing || ws.sending || ws.attaching);
  const hasContent = $derived(!!ws.draft.trim() || ws.attachments.length > 0);
  const canSend = $derived(!disabled && hasContent && (ws.routable || ws.draft.startsWith('/')));
  function addFiles(list: FileList | null) {
    if (!list?.length) return;
    void ws.attachFiles(Array.from(list));
    input.focus();
  }
  const details = $derived(
    `Контекст: ${context?.tokens?.toLocaleString('ru') ?? '—'} / ${context?.contextWindow?.toLocaleString('ru') ?? '—'}\nВсего токенов: ${ws.stats.tokens?.total?.toLocaleString('ru') ?? '—'}\nСтоимость: $${ws.stats.cost?.toFixed(4) ?? '—'}`,
  );
  onMount(() => {
    input.focus();
  });
  function complete(name: string) {
    ws.draft = `/${name} `;
    input.focus();
  }
  function send() {
    if (canSend) {
      void ws.submit(mode);
      input.focus();
    }
  }
  function keydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (slash.length) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        slashClosed = true;
        return;
      }
      if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        selected = (selected + (event.key === 'ArrowDown' ? 1 : -1) + slash.length) % slash.length;
        return;
      }
      if (
        event.key === 'Tab' ||
        (event.key === 'Enter' && !event.shiftKey && ws.draft !== '/' + slash[selected]?.name)
      ) {
        event.preventDefault();
        complete((slash[selected] || slash[0]).name);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  }
  $effect(() => {
    const draft = ws.draft;
    tick().then(() => {
      if (input) {
        input.style.height = 'auto';
        input.style.height = Math.min(175, Math.max(58, draft ? input.scrollHeight : 58)) + 'px';
      }
    });
  });
</script>

<div class="compose">
  {#each Object.values(ws.widgets).filter(Boolean) as widget}<div class="widget">{widget}</div>{/each}
  {#if ws.queued.length}<div class="widget ellipsis">
      В очереди: {ws.queued.length} · {ws.queued.join(' · ')}
    </div>{/if}
  {#if slash.length}
    <div class="slash-menu">
      {#each slash as command, i}
        <button
          class:highlight={i === selected}
          onpointermove={() => (selected = i)}
          onclick={() => complete(command.name)}
        >
          <strong>/{command.name}</strong><span class="ellipsis grow">
            {command.description || command.source}
          </span><CornerDownLeft size={14} />
        </button>
      {/each}
    </div>
  {/if}
  <div
    class="composer"
    class:dragging
    role="group"
    aria-label="Ввод сообщения"
    ondragover={(event) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      dragging = !disabled;
      event.dataTransfer.dropEffect = disabled ? 'none' : 'copy';
    }}
    ondragleave={(event) => {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)))
        dragging = false;
    }}
    ondrop={(event) => {
      dragging = false;
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      if (!disabled) addFiles(event.dataTransfer.files);
    }}
  >
    {#if ws.attachments.length}
      <div class="attachments">
        {#each ws.attachments as file}
          <button
            class="chip"
            {disabled}
            title={`${file.name} · ${Math.ceil(file.size / 1024)} КиБ`}
            aria-label={`Убрать ${file.name}`}
            onclick={() => (ws.attachments = ws.attachments.filter((f) => f !== file))}
          >
            {#if file.type === 'image'}<img src={imageUrl(file)} alt="" />{:else}<FileText size={15} />{/if}
            <span class="ellipsis">{file.name}</span><X size={13} />
          </button>
        {/each}
      </div>
    {/if}
    <textarea
      id="prompt"
      bind:this={input}
      aria-label="Сообщение"
      bind:value={ws.draft}
      onkeydown={keydown}
      onpaste={(event) => {
        if (event.clipboardData?.files.length && !disabled) {
          event.preventDefault();
          addFiles(event.clipboardData.files);
        }
      }}
      oninput={() => {
        selected = 0;
        slashClosed = false;
      }}
      placeholder={ws.running
        ? 'Уточните задачу, пока Pi работает…'
        : 'Опишите задачу или введите / для команд…'}
      rows="2"></textarea>
    <div class="controls">
      <input
        type="file"
        hidden
        multiple
        bind:this={files}
        onchange={() => {
          addFiles(files.files);
          files.value = '';
        }}
      />
      <button
        class="icon"
        aria-label="Прикрепить файлы"
        {disabled}
        title={ws.imagesAllowed ? 'Прикрепить текст или изображения' : 'Прикрепить текстовые файлы'}
        onclick={() => files.click()}
      >
        {#if ws.attaching}<LoaderCircle class="spin" size={15} />{:else}<Paperclip size={15} />{/if}
      </button>
      <button
        class="icon"
        title="Команды Pi"
        aria-label="Команды Pi"
        disabled={!ws.commands.length || (!!ws.draft.trim() && !ws.draft.startsWith('/'))}
        onclick={() => {
          ws.draft = ws.draft === '/' ? '' : '/';
          slashClosed = false;
          input.focus();
        }}
      >
        <Slash size={15} />
      </button>
      <i></i>
      <button
        class="ghost model"
        aria-label="Выбрать модель"
        title={ws.model ? `${ws.providerName(ws.model.provider)} / ${ws.model.id}` : 'Добавить провайдера'}
        disabled={ws.busy}
        onclick={() => {
          if (ws.models.length) picker = true;
          else providers();
        }}
      >
        <Box size={15} /><span class="ellipsis">
          {ws.routable
            ? ws.model?.name || ws.model?.id
            : ws.models.length
              ? 'Выбрать модель'
              : 'Подключить модель'}
        </span><ChevronDown size={13} />
      </button>
      {#if ws.routable && ws.model?.reasoning && ws.levels.length}
        <label class="level" title={`Pi: ${ws.level} · API: ${levelName(ws.model, ws.level)}`}>
          <Brain size={15} /><span class="ellipsis">{levelName(ws.model, ws.level)}</span><ChevronDown
            size={13}
          /><select
            aria-label="Уровень reasoning"
            disabled={ws.busy}
            value={ws.level}
            onchange={(e) => ws.select(e.currentTarget.value)}
          >
            {#each ws.levels as level}
              {@const name = levelName(ws.model, level)}
              <option value={level}>{name === level ? name : `${name} · ${level}`}</option>
            {/each}
          </select>
        </label>
      {/if}
      <div class="grow"></div>
      {#if ws.running}
        <button
          class="ghost mode"
          title="Как отправить сообщение при работающем агенте"
          onclick={() => (mode = mode === 'steer' ? 'followUp' : 'steer')}
        >
          <ListPlus size={15} />{mode === 'steer' ? 'Уточнить' : 'В очередь'}
        </button>
        <button class="stop" title="Остановить · Esc" aria-label="Остановить" onclick={() => ws.abort()}>
          <Square size={13} fill="currentColor" />
        </button>
      {:else if context?.percent != null}
        <span class="usage" title={details}><CircleGauge size={14} />{Math.round(context.percent)}%</span>
      {/if}
      {#if !ws.running || hasContent}
        <button class="send" aria-label="Отправить" disabled={!canSend} onclick={send}>
          {#if ws.sending}<LoaderCircle class="spin" size={17} />{:else}<ArrowUp
              size={19}
              strokeWidth={2.2}
            />{/if}
        </button>
      {/if}
    </div>
  </div>
  <TokenUsage stats={ws.stats} />
</div>
{#if picker}<ModelPicker close={() => (picker = false)} {providers} />{/if}

<style>
  .compose {
    position: relative;
    width: 100%;
    margin: 0 auto;
    text-align: left;
  }
  .composer {
    border-radius: 20px;
    border: 1px solid var(--edge);
    background: var(--raised);
    box-shadow:
      0 6px 24px #0000000c,
      inset 0 1px #ffffff04;
    transition:
      border-color 0.15s,
      box-shadow 0.15s;
  }
  .composer.dragging {
    outline: 2px dashed var(--accent);
    background: var(--tint);
  }
  .composer:focus-within {
    border-color: color-mix(in srgb, var(--accent) 42%, var(--edge));
    box-shadow:
      0 0 0 3px var(--glow),
      0 8px 25px #0000000d;
  }
  textarea {
    font: 400 var(--chat-size)/1.55 var(--chat);
    border: none;
    background: none;
    outline: none;
    box-shadow: none;
    resize: none;
    display: block;
    padding: 0 18px;
    min-height: 58px;
    margin: 17px 0 9px;
  }
  .attachments {
    display: flex;
    gap: 7px;
    overflow-x: auto;
    padding: 12px 13px 0;
  }
  .chip {
    flex: 0 0 auto;
    max-width: 190px;
    background: var(--hover);
    color: var(--sub);
    font-size: 12px;
    padding: 5px 9px;
    height: 36px;
  }
  .chip img {
    width: 26px;
    height: 26px;
    object-fit: cover;
    border-radius: 4px;
  }
  .controls {
    display: flex;
    align-items: center;
    gap: 3px;
    padding: 0 11px 11px;
    color: var(--sub);
  }
  i {
    width: 1px;
    background: var(--edge);
    height: 15px;
    margin: 0 2px;
  }
  .controls button,
  .level {
    font-size: calc(1rem - 1px);
    padding: 0 8px;
    gap: 6px;
    height: 30px;
    font-weight: 500;
    min-width: 0;
  }
  .model {
    max-width: 48%;
  }
  .level {
    display: flex;
    align-items: center;
    max-width: 24%;
    position: relative;
    border-radius: 8px;
  }
  .level:hover {
    background: var(--hover);
  }
  .level select {
    position: absolute;
    inset: 0;
    cursor: pointer;
    opacity: 0;
  }
  .usage {
    display: flex;
    gap: 5px;
    font-size: 11px;
    align-items: center;
    color: var(--muted);
    margin: 0 10px;
  }
  .controls .send,
  .controls .stop {
    width: 32px;
    height: 32px;
    min-width: 32px;
    padding: 0;
    background: var(--action);
    color: var(--ink);
    border-radius: 11px;
  }
  .controls .stop {
    background: var(--fg);
    color: var(--bg);
  }
  .send:disabled {
    opacity: 0.52;
  }
  .slash-menu {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 0;
    right: 0;
    z-index: 5;
    box-shadow: 0 12px 30px #0003;
    border-radius: 14px;
    padding: 6px;
    border: 1px solid var(--edge);
    background: var(--raised);
    max-height: 30vh;
    overflow: auto;
  }
  .slash-menu button {
    padding: 9px;
    width: 100%;
    text-align: left;
    gap: 12px;
  }
  .slash-menu span {
    font-size: 12px;
    color: var(--muted);
    font-weight: 400;
  }
  .highlight {
    background: var(--hover);
  }
  .widget {
    white-space: pre-wrap;
    color: var(--sub);
    margin: 0 6px 8px;
    font-size: 12px;
    max-height: 64px;
    overflow: auto;
  }
  @media (max-width: 980px) {
    .usage {
      display: none;
    }
    .mode {
      font-size: 0 !important;
    }
    .model {
      max-width: 36%;
    }
  }
</style>
