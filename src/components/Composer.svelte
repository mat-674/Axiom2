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
    Paperclip,
    FileText,
    X,
  } from '@lucide/svelte';
  import { onMount } from 'svelte';
  import { sendFrom, selection } from '../lib/motion.ts';
  import ModelPicker from './ModelPicker.svelte';
  import type { Chat } from '../lib/chat.svelte.ts';
  import { imageUrl } from '../lib/attachments.ts';
  import { levelName } from '../lib/models.ts';
  let { chat: ws, providers }: { chat: Chat; providers: () => void } = $props();
  let input: HTMLTextAreaElement;
  let files: HTMLInputElement;
  let dragging = $state(false);
  let picker = $state(false);
  let selected = $state(0);
  let slashClosed = $state(false);
  const slash = $derived(
    !slashClosed && /^\/[^\s]*$/.test(ws.draft)
      ? ws.commands.filter((c) => c.name.toLowerCase().includes(ws.draft.slice(1).toLowerCase())).slice(0, 7)
      : [],
  );
  const disabled = $derived(
    !ws.ready ||
      ws.connecting ||
      ws.changing ||
      ws.sending ||
      ws.attaching ||
      ws.stopping ||
      ws.project.workspace.changing,
  );
  const hasContent = $derived(!!ws.draft.trim() || ws.attachments.length > 0);
  const canSend = $derived(!disabled && hasContent && (ws.routable || ws.draft.startsWith('/')));
  function addFiles(list: FileList | null) {
    if (!list?.length) return;
    void ws.attachFiles(Array.from(list));
    input.focus();
  }
  onMount(() => {
    input.focus();
  });
  // Pi can consume a command, queue it, or send a user row in a later RPC
  // event. Only an appended row in the same live session gets the gesture.
  let pending = $state.raw<{ offset: number; deliver: () => Promise<void> }>();
  $effect(() => {
    if (!pending) return;
    if (!ws.ready || ws.connecting || ws.draft || ws.error || ws.dialogs.length || ws.queued.length) {
      pending = undefined;
    } else if (ws.rows.slice(pending.offset).some((row) => row.kind === 'user')) {
      void pending.deliver();
      pending = undefined;
    }
  });
  function complete(name: string) {
    ws.draft = `/${name} `;
    input.focus();
  }
  function send() {
    if (canSend) {
      const deliver = !ws.running && sendFrom(input);
      pending = deliver ? { offset: ws.rows.length, deliver } : undefined;
      void ws.submit();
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
</script>

<div class="compose">
  {#each Object.values(ws.widgets).filter(Boolean) as widget}<div class="widget">{widget}</div>{/each}
  {#if ws.queued.length}<div class="widget ellipsis">
      В очереди: {ws.queued.length} · {ws.queued.join('; ')}
    </div>{/if}
  {#if slash.length}
    <div class="slash-menu" use:selection={selected}>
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
      rows="1"></textarea>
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
        title={ws.model
          ? `${ws.project.workspace.providerName(ws.model.provider)} / ${ws.model.id}`
          : 'Добавить провайдера'}
        disabled={ws.busy}
        onclick={() => {
          if (ws.models.length) picker = true;
          else providers();
        }}
      >
        <Box size={15} />{#key `${ws.model?.provider}/${ws.model?.id}`}<span class="ellipsis">
            {ws.routable
              ? ws.model?.name || ws.model?.id
              : ws.models.length
                ? 'Выбрать модель'
                : 'Подключить модель'}
          </span>{/key}<ChevronDown size={13} />
      </button>
      {#if ws.routable && ws.model?.reasoning && ws.levels.length}
        <label class="level" title={`Pi: ${ws.level} · API: ${levelName(ws.model, ws.level)}`}>
          <Brain size={15} />{#key ws.level}<span class="ellipsis">
              {levelName(ws.model, ws.level)}
            </span>{/key}<ChevronDown size={13} /><select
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
          onclick={() => (ws.mode = ws.mode === 'steer' ? 'followUp' : 'steer')}
        >
          <ListPlus size={15} />{ws.mode === 'steer' ? 'Уточнить' : 'В очередь'}
        </button>
        <button
          class="stop"
          disabled={ws.stopping}
          title="Остановить · Esc"
          aria-label="Остановить"
          onclick={() => ws.abort()}
        >
          <Square size={13} fill="currentColor" />
        </button>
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
</div>
{#if picker}<ModelPicker chat={ws} close={() => (picker = false)} {providers} />{/if}

<style>
  .compose {
    position: relative;
    width: 100%;
    margin: 0 auto;
    text-align: left;
  }
  .composer {
    position: relative;
    border-radius: var(--radius-dialog);
    border: 1px solid var(--field-edge);
    background: var(--writing);
    box-shadow: var(--shadow-raised);
  }
  .composer:focus-within:not(.dragging) {
    outline: 1px solid var(--plate-edge);
    outline-offset: -1px;
  }
  .composer:has(#prompt:focus-visible) {
    border-color: var(--plate-edge);
    box-shadow: var(--shadow-raised);
  }
  .composer.dragging {
    outline: 2px dashed var(--accent);
    background: var(--tint);
  }
  #prompt {
    font: 400 var(--chat-size)/1.55 var(--chat);
    border: none;
    background: none;
    outline-color: transparent;
    border-radius: 0;
    border-inline-start: 1px solid var(--field-edge);
    resize: none;
    display: block;
    padding: 0 18px 0 17px;
    field-sizing: content;
    min-height: 1lh;
    max-height: min(12lh, 35cqh);
    overflow-y: auto;
    margin: 15px 0 12px;
  }
  #prompt:focus-visible {
    outline: 2px solid transparent;
    border-inline-start-color: var(--plate-edge);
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
    animation: lift var(--dur-short) var(--ease-out);
  }
  .chip:not(:disabled):hover {
    color: var(--danger);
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
    color: var(--fg);
  }
  .model :global(.lucide-box) {
    color: var(--bar-cold);
  }
  .model:enabled:hover :global(.lucide-box) {
    transform: rotate(30deg);
  }
  .level {
    display: flex;
    align-items: center;
    max-width: 24%;
    position: relative;
    border-radius: var(--radius-control);
  }
  .level:focus-within {
    outline: 2px solid var(--color-focus);
    outline-offset: 1px;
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
  .controls .send,
  .controls .stop {
    width: 32px;
    height: 32px;
    min-width: 32px;
    padding: 0;
    background: var(--action);
    color: var(--color-accent-ink);
    border-radius: var(--send-shape);
  }
  .controls .stop {
    background: var(--fg);
    color: var(--bg);
  }
  .controls .send:disabled {
    color: var(--sub);
    background: var(--edge);
    opacity: 0.72;
    cursor: not-allowed;
  }
  .controls .send:enabled {
    box-shadow: inset 0 -2px var(--action-line);
  }
  .controls .send:enabled:hover :global(.lucide-arrow-up) {
    transform: translateY(-2px);
  }
  .controls .stop:hover {
    background: var(--sub);
  }
  @media (prefers-reduced-motion: reduce) {
    .controls .send:enabled:hover :global(.lucide-arrow-up),
    .model:enabled:hover :global(.lucide-box) {
      transform: none;
    }
  }
  .slash-menu {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 0;
    right: 0;
    z-index: 5;
    transform-origin: 12% bottom;
    box-shadow: var(--shadow-popover);
    border-radius: var(--radius-panel);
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
    color: var(--accent);
  }
  :global(.conversation.empty) .widget {
    background: var(--shortcut);
    color: var(--sun-text);
    padding-inline: 8px;
    border-radius: var(--radius-sm);
    overflow-wrap: anywhere;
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
    .mode {
      font-size: 0 !important;
    }
    .model {
      max-width: 36%;
    }
  }
</style>
