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
  import { levelName } from '../lib/types.ts';
  let {
    chat: ws,
    providers,
    narrow,
    offline,
  }: {
    chat: Chat;
    providers: () => void;
    narrow: boolean;
    offline: boolean;
  } = $props();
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
    offline ||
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
    if (!narrow) input.focus();
  }
  onMount(() => {
    // Opening a conversation to read it should not summon the soft keyboard.
    if (!narrow) input.focus();
  });
  // A shrinking textarea keeps its old scrollTop in Chromium until the next
  // keystroke. Keep a trailing caret visible without changing a selection or IME.
  $effect(() => {
    if (!narrow) return;
    const observer = new ResizeObserver(() => {
      if (document.activeElement === input && input.selectionStart === input.value.length)
        input.scrollTop = input.scrollHeight;
    });
    observer.observe(input);
    return () => observer.disconnect();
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
      if (!narrow) input.focus();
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
      // Gboard's return key inserts a line break. Use the send button on touchscreens.
      if (ws.project.workspace.runtimes.android && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      send();
    }
  }
</script>

<div class="compose">
  <div class="widgets">
    {#each Object.values(ws.widgets).filter(Boolean) as widget}<div class="widget">{widget}</div>{/each}
    {#if ws.queued.length}<div class="widget ellipsis">
        В очереди: {ws.queued.length} · {ws.queued.join('; ')}
      </div>{/if}
  </div>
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
      dragging = !disabled && ws.canAttach;
      event.dataTransfer.dropEffect = dragging ? 'copy' : 'none';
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
          ? narrow
            ? ws.mode === 'followUp' ? 'Сообщение в очередь…' : 'Уточните задачу…'
            : 'Уточните задачу, пока Pi работает…'
          : narrow
            ? 'Сообщение для Pi…'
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
        onclick={() => {
          if (ws.canAttach) files.click();
          else ws.error = 'Обновите Axiom2 на устройстве выполнения для отправки вложений.';
        }}
      >
        {#if ws.attaching}<LoaderCircle class="spin" size={15} />{:else}<Paperclip size={15} />{/if}
      </button>
      <button
        class="icon"
        title="Команды Pi"
        aria-label="Команды Pi"
        aria-expanded={!!slash.length}
        hidden={narrow && !ws.commands.length}
        disabled={!ws.commands.length || (!!ws.draft && !/^\/[^\s]*$/.test(ws.draft))}
        onpointerdown={(e) => { if (narrow && document.activeElement === input) e.preventDefault(); }}
        onclick={() => {
          if (ws.draft.length > 1) slashClosed = !slashClosed;
          else {
            ws.draft = ws.draft === '/' ? '' : '/';
            selected = 0;
            slashClosed = false;
          }
          input.focus({ preventScroll: true });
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
        disabled={offline || ws.busy}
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
            disabled={offline || ws.busy}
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
          aria-label={ws.mode === 'steer' ? 'Уточнить задачу' : 'Отправить в очередь'}
          aria-pressed={ws.mode === 'followUp'}
          onpointerdown={(e) => { if (narrow && document.activeElement === input) e.preventDefault(); }}
          title="Как отправить сообщение при работающем агенте"
          onclick={() => (ws.mode = ws.mode === 'steer' ? 'followUp' : 'steer')}
        >
          {#if narrow && ws.mode === 'steer'}<CornerDownLeft size={16} />{:else}<ListPlus size={16} />{/if}
          <span class="ellipsis">{ws.mode === 'steer' ? 'Уточнить' : 'В очередь'}</span>
        </button>
        <button
          class="stop"
          disabled={offline || ws.stopping}
          title="Остановить · Esc"
          aria-label="Остановить"
          onclick={() => ws.abort()}
        >
          <Square size={13} fill="currentColor" />
        </button>
      {/if}
      {#if !ws.running || hasContent}
        <button
          class="send"
          aria-label="Отправить"
          disabled={!canSend}
          onpointerdown={(event) => {
            if (narrow && document.activeElement === input) event.preventDefault();
          }}
          onclick={send}
        >
          {#if ws.sending}<LoaderCircle class="spin" size={17} />{:else}<ArrowUp
              size={19}
              strokeWidth={2.2}
            />{/if}
        </button>
      {/if}
    </div>
  </div>
</div>
{#if picker}<ModelPicker chat={ws} close={() => (picker = false)} {providers} {offline} />{/if}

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
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    .widgets:not(:empty) {
      max-height: 40px;
      margin-bottom: 3px;
      overflow-y: auto;
    }
    .widget {
      line-height: 20px;
      margin-bottom: 0;
    }
    @container (height < 300px) {
      .widgets:not(:empty) {
        max-height: 20px;
      }
    }
    .composer {
      border-radius: 25px;
      border-color: color-mix(in srgb, var(--field-edge) 52%, var(--writing));
      box-shadow: 0 4px 15px -9px var(--depth);
      transition: border-color 160ms ease, box-shadow 160ms ease;
    }
    .composer:has(#prompt:focus) {
      border-color: var(--tint-edge);
      box-shadow: 0 2px 18px -8px var(--depth);
    }
    #prompt {
      font-size: max(16px, var(--chat-size));
      line-height: 1.4;
      margin: 15px 0 8px;
      padding-inline: 17px;
      border: none;
      max-height: min(7lh, 30cqh);
    }
    .attachments {
      padding: 10px 10px 0;
      scrollbar-width: none;
    }
    .controls {
      padding: 0 7px 7px;
      gap: 4px;
    }
    .controls button,
    .controls .level {
      min-height: 44px;
      min-width: 42px;
      gap: 5px;
      padding-inline: 5px;
      font-size: 13px;
    }
    .controls .icon {
      color: var(--sub);
      border-radius: 50%;
    }
    .controls .icon:first-of-type { background: var(--hover); }
    .controls .icon[aria-expanded='true'] { background: var(--tint); color: var(--accent); }
    .controls .icon :global(svg) { width: 20px; height: 20px; }
    .controls .send, .controls .stop {
      width: 44px;
      min-width: 44px;
      transition: background-color 155ms ease-out, transform 150ms var(--ease-out);
    }
    .controls .stop { background: var(--tint); color: var(--danger); }
    .controls .send :global(svg) { width: 22px; height: 22px; }
    .controls .send:disabled { background: var(--hover); color: var(--muted); }
    .controls .model {
      flex-shrink: 1;
      max-width: 60%;
      padding-inline: 3px;
      color: var(--fg);
    }
    .controls .level {
      flex-shrink: 0;
      max-width: 23%;
      color: var(--accent);
    }
    .controls .level select { height: 100%; }
    .controls .level .ellipsis { font-weight: 525; }
    @container (height < 410px) {
      #prompt { margin: 8px 0 4px; }
      .controls { padding-block-end: 4px; }
      .controls button, .controls .level { min-height: 40px; min-width: 40px; }
      .controls .send, .controls .stop { width: 40px; min-width: 40px; }
    }
    /* Model and reasoning are locked during a turn. Use the same space to
       show whether the next message will steer Pi or wait in the queue. */
    .controls:has(.stop) :is(.model, .level) { display: none; }
    .controls .mode {
      flex-shrink: 1;
      font-size: 13px !important;
      padding-inline: 9px;
      border: 1px solid var(--line);
      border-radius: 20px;
      color: var(--fg);
    }
    .controls .mode[aria-pressed='true'] {
      color: var(--accent);
      background: var(--tint);
    }
    .controls i, .level :global(.lucide-chevron-down),
    .controls .model :global(.lucide-box) { display: none; }
    @container (width < 365px) {
      .controls { gap: 1px; }
      .controls .mode { padding-inline: 6px; }
      .controls .level :global(.lucide-brain) { display: none; }
      .controls .level { padding-inline: 3px; }
      .controls:has(.stop):has(.send) .icon[aria-expanded] { display: none; }
    }
    .slash-menu {
      max-height: min(240px, 40cqh);
    }
    .slash-menu button {
      min-height: 44px;
      gap: 8px;
    }
    .slash-menu strong {
      overflow-wrap: anywhere;
    }
  }
</style>
