<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import {
    ChevronDown,
    LoaderCircle,
    Maximize2,
    MessageSquarePlus,
    Minimize2,
    Minus,
    Plus,
    RefreshCw,
    SquareTerminal,
    X,
  } from '@lucide/svelte';
  import { ws } from '../lib/workspace.svelte.ts';
  import { fonts } from '../lib/typography.svelte.ts';
  import { drawer, selection } from '../lib/motion.ts';
  import { panel, toggleTerminal, resetTerminal } from '../lib/terminal.svelte.ts';
  import { PtyTab, shellName } from '../lib/pty.svelte.ts';
  import { basename, errorText } from '../lib/types.ts';

  let { light }: { light: boolean } = $props();
  let shells = $state<string[]>([]);
  let tabs = $state.raw<PtyTab[]>([]);
  let active = $state.raw<PtyTab>();
  let failure = $state('');
  let applying = $state(false);
  let height = $state(Number(localStorage.getItem('terminal:height')) || 300);
  let drag = $state(false);
  let lastConfig = '';
  let lastProject = '';
  let unmounted = false;
  let terminal = $state<HTMLElement>();
  let retained = $state(false);
  let tall = $state(false);
  $effect.pre(() => {
    if (!terminal) return;
    const open = panel.visible,
      full = panel.maximized;
    drawer(terminal, open, full, () => {
      if (!panel.visible) retained = false;
    });
    if (open) {
      retained = true;
      tall = full;
    }
  });
  const phoneKeys = [
    ['Esc', '\x1b'],
    ['Tab', '\t'],
    ['Ctrl+C', '\x03'],
    ['Ctrl+D', '\x04'],
    ['←', '\x1b[D'],
    ['↑', '\x1b[A'],
    ['↓', '\x1b[B'],
    ['→', '\x1b[C'],
    ['↵', '\r'],
  ];
  const mono = $derived(fonts.find((f) => f.id === 'mono')!);
  const blocked = $derived(tabs.length >= 8 || ws.connecting || ws.changing || !shells.length);
  const otherProject = $derived(active && active.project !== ws.cwd);
  const otherRuntime = $derived(
    active &&
      (active.runtime !== ws.runtime ||
        (active.runtime === 'bundled' && active.version !== ws.runtimes.version)),
  );
  const config = () => invoke<string>('terminal_config', { profile: ws.profile, expected: ws.cwd || null });

  function add(shell?: string) {
    if (blocked || unmounted) return;
    const preferred = shell || localStorage.getItem('terminal:shell') || '';
    const id = shells.includes(preferred) ? preferred : shells[0];
    localStorage.setItem('terminal:shell', id);
    active = new PtyTab(id);
    tabs = [...tabs, active];
    panel.count = tabs.length;
  }
  function close(tab: PtyTab) {
    const index = tabs.indexOf(tab);
    tabs = tabs.filter((t) => t !== tab);
    if (tab === active) active = tabs[Math.min(index, tabs.length - 1)];
    panel.count = tabs.length;
    if (!tabs.length) {
      if (panel.dirty) ws.notify('Настройки Pi изменились. Применить их можно в терминале.');
      const dirty = panel.dirty;
      resetTerminal();
      panel.dirty = dirty;
      void tick().then(() => document.getElementById('prompt')?.focus());
    }
  }
  function attach(node: HTMLDivElement, tab: PtyTab) {
    tab.attach(node);
    return { destroy: () => tab.dispose() };
  }
  async function check() {
    if (unmounted || applying || ws.connecting || ws.changing || panel.dirty) return;
    const cwd = ws.cwd;
    try {
      const current = await config();
      if (!unmounted && !applying && cwd === ws.cwd) {
        if (lastProject === cwd && lastConfig && lastConfig !== current) panel.dirty = true;
        lastProject = cwd;
        lastConfig = current;
      }
    } catch {
      /* A temporarily unavailable profile shouldn't interrupt the shell. */
    }
  }
  async function apply() {
    if (applying || ws.busy) return;
    applying = true;
    try {
      const cwd = ws.cwd;
      await ws.readProviders();
      if (unmounted || ws.busy || ws.cwd !== cwd) return;
      if (cwd) await ws.reload();
      if (cwd && ws.error) throw Error(ws.error);
      const current = await config();
      if (unmounted || ws.cwd !== cwd) return;
      lastProject = cwd;
      lastConfig = current;
      panel.dirty = false;
      ws.notify('Настройки Pi применены');
      active?.focus();
    } catch (e) {
      ws.notify(errorText(e));
    } finally {
      applying = false;
    }
  }
  async function toChat() {
    const text = active?.selection();
    if (!text || !ws.ready || otherProject) return;
    if (text.length > 64000) {
      ws.notify('Выделите фрагмент до 64 000 символов.');
      return;
    }
    const fence = '`'.repeat(Math.max(3, ...Array.from(text.matchAll(/`{3,}/g), (m) => m[0].length + 1)));
    ws.draft += (ws.draft ? '\n\n' : '') + `${fence}text\n${text.replaceAll('\r\n', '\n')}\n${fence}\n`;
    panel.maximized = false;
    await tick();
    const prompt = document.getElementById('prompt') as HTMLTextAreaElement | null;
    prompt?.focus();
    prompt?.setSelectionRange(ws.draft.length, ws.draft.length);
  }
  function resize(value: number) {
    height = Math.max(165, Math.min(window.innerHeight - 320, value));
  }
  function persist() {
    drag = false;
    localStorage.setItem('terminal:height', String(height));
  }
  onMount(() => {
    const timer = setInterval(check, 2500);
    void Promise.all([invoke<string[]>('terminal_shells'), check()])
      .then(([list]) => {
        if (unmounted) return;
        shells = list;
        if (!list.length) failure = 'Не найдена доступная оболочка.';
      })
      .catch((e) => (failure = errorText(e)));
    return () => {
      unmounted = true;
      clearInterval(timer);
    };
  });
  // If opened while Pi is reconnecting, wait for the real project instead of starting in HOME.
  $effect(() => {
    if (panel.visible && !tabs.length && !blocked) add();
  });
  $effect(() => {
    const tab = active;
    if (panel.visible && tab) {
      void tick().then(() => {
        if (panel.visible && active === tab && !document.querySelector('dialog[open]')) tab.focus();
        document.querySelector('.term-tab.current')?.scrollIntoView({
          block: 'nearest',
          inline: 'nearest',
          container: 'nearest',
        } as ScrollIntoViewOptions);
      });
    }
  });
  $effect(() => {
    const family = mono.families[mono.family];
    const size = mono.size;
    for (const tab of tabs) tab.appearance(light, family, size);
  });
</script>

<section
  class="terminal"
  aria-label="Терминал окружения"
  bind:this={terminal}
  inert={!panel.visible}
  class:hidden={!retained}
  class:full={tall}
  style:--pane-height={`${height}px`}
>
  {#if !panel.maximized}
    <button
      class="grip"
      class:drag
      aria-label="Изменить высоту терминала"
      title="Перетащите для изменения высоты"
      onpointerdown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag = true;
      }}
      onpointermove={(e) => {
        if (drag) resize(window.innerHeight - e.clientY);
      }}
      onlostpointercapture={persist}
      ondblclick={() => {
        height = 300;
        persist();
      }}
      onkeydown={(e) => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          resize(height + (e.key === 'ArrowUp' ? 30 : -30));
          persist();
        }
      }}
    ></button>
  {/if}
  <div class="toolbar">
    <div
      class="tab-list"
      use:selection={active}
      role="group"
      aria-label="Вкладки терминала"
      onwheel={(e) => {
        if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
      }}
    >
      {#each tabs as tab, i (tab)}
        <div class="term-tab" class:current={tab === active}>
          <button
            class="tab-label"
            title={`${tab.label} · ${tab.cwd}`}
            aria-pressed={tab === active}
            onclick={() => {
              active = tab;
              tab.focus();
            }}
          >
            {#if tab.status === 'starting'}<LoaderCircle class="spin" size={13} />{:else}<SquareTerminal
                size={14}
              />{/if}
            {tab.label}{tabs.length > 1 ? ' ' + (i + 1) : ''}
          </button>
          <button
            class="kill"
            aria-label={`Закрыть терминал ${i + 1}`}
            title="Завершить процессы и закрыть вкладку"
            onclick={() => close(tab)}
          >
            <X size={13} />
          </button>
        </div>
      {/each}
    </div>
    <button
      class="icon"
      title={tabs.length >= 8 ? 'Можно открыть до 8 терминалов' : 'Новый терминал'}
      aria-label="Новый терминал"
      disabled={blocked}
      onclick={() => add()}
    >
      <Plus size={16} />
    </button>
    <label class="choose" title="Открыть в другой оболочке">
      <ChevronDown size={14} />
      <select
        aria-label="Оболочка новой вкладки"
        disabled={blocked}
        onchange={(e) => {
          add(e.currentTarget.value);
          e.currentTarget.value = '';
        }}
      >
        <option value="" disabled>Новая вкладка</option>
        {#each shells as shell}<option value={shell}>{shellName[shell]}</option>{/each}
      </select>
    </label>
    <div class="grow"></div>
    <button
      class="icon"
      disabled={!active?.selected || !ws.ready || otherProject}
      aria-label="Вставить выделенное в чат"
      title="Вставить выделенное в черновик чата"
      onmousedown={(e) => e.preventDefault()}
      onclick={toChat}
    >
      <MessageSquarePlus size={15} />
    </button>
    <button
      class="icon"
      class:accent={panel.dirty}
      disabled={ws.busy || applying}
      title="Перечитать настройки и переподключить Pi"
      aria-label="Применить настройки Pi"
      onclick={apply}
    >
      <RefreshCw class={applying ? 'spin' : ''} size={14} />
    </button>
    <button
      class="icon"
      aria-label={panel.maximized ? 'Восстановить высоту' : 'Развернуть терминал'}
      title={panel.maximized ? 'Восстановить высоту' : 'Развернуть терминал'}
      onclick={() => {
        panel.maximized = !panel.maximized;
        active?.focus();
      }}
    >
      {#if panel.maximized}<Minimize2 size={14} />{:else}<Maximize2 size={14} />{/if}
    </button>
    <button
      class="icon"
      title="Скрыть терминал · Ctrl+`"
      aria-label="Скрыть терминал"
      onclick={toggleTerminal}
    >
      <Minus size={16} />
    </button>
  </div>
  {#if active && ws.runtimes.android}
    <div class="phone-keys" role="group" aria-label="Клавиши терминала">
      {#each phoneKeys as key}
        <button
          disabled={active.status !== 'running'}
          onpointerdown={(e) => e.preventDefault()}
          onclick={() => active?.sendKey(key[1])}
        >
          {key[0]}
        </button>
      {/each}
    </div>
  {:else if active}
    <div class="context">
      <span class="environment" class:accent={otherRuntime} title={ws.runtimes[active.profile]}>
        {active.runtime === 'bundled' ? `Встроенный Pi ${active.version ?? ''}` : 'Системный Pi'} · {ws.profileName}
      </span>
      <span class="ellipsis grow" class:accent={otherProject} title={'Начальная папка: ' + active.cwd}>
        {active.cwd ? basename(active.cwd) : ''}
      </span>
      {#if otherProject || otherRuntime}<button class="link" disabled={blocked} onclick={() => add()}>
          Открыть здесь
        </button>{/if}
      {#if panel.dirty}<button
          class="link"
          title="Настройки Pi изменились"
          disabled={ws.busy || applying}
          onclick={apply}
        >
          Применить изменения
        </button>{/if}
    </div>
  {/if}
  {#if failure}<div class="problem">{failure}</div>{/if}
  {#each tabs as tab (tab)}
    <div class="surface" class:hidden={active !== tab}>
      <div class="viewport" use:attach={tab}></div>
      {#if tab.status === 'ended' || tab.error}
        <div class="ended">
          <span>{tab.error || 'Процесс завершён'}</span>
          <button
            class="link"
            disabled={ws.connecting || ws.changing}
            onclick={() => {
              const i = tabs.indexOf(tab);
              const replacement = new PtyTab(tab.shell);
              active = replacement;
              tabs = tabs.map((current, position) => (position === i ? replacement : current));
            }}
          >
            Запустить заново
          </button>
        </div>
      {/if}
    </div>
  {/each}
</section>

<style>
  .terminal {
    height: clamp(165px, var(--pane-height), calc(100dvh - 320px));
    position: relative;
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    min-height: 0;
    border-top: 1px solid var(--edge);
    background: var(--input);
  }
  .terminal[inert] {
    position: absolute;
    inset: auto 0 0;
  }
  .terminal.full[inert] {
    top: 56px;
  }
  .full {
    height: auto;
    flex: 1;
  }
  .grip {
    position: absolute;
    z-index: 5;
    top: -4px;
    left: 0;
    right: 0;
    height: 8px;
    cursor: ns-resize;
    touch-action: none;
  }
  .grip:hover::before,
  .grip.drag::before {
    content: '';
    height: 2px;
    background: var(--accent);
    width: 100%;
  }
  .toolbar,
  .tab-list,
  .term-tab,
  .context,
  .ended {
    display: flex;
    min-width: 0;
    align-items: center;
  }
  .toolbar {
    padding: 0 10px 0 12px;
    gap: 2px;
    min-height: 38px;
    border-bottom: 1px solid var(--line);
    background: var(--side);
  }
  .tab-list {
    overflow-x: auto;
    scrollbar-width: none;
    gap: 3px;
  }
  .term-tab {
    padding: 0 5px 0 9px;
    white-space: nowrap;
    flex-shrink: 0;
    border-radius: var(--radius-control);
    gap: 6px;
    color: var(--sub);
    height: 27px;
  }
  .term-tab:hover,
  .choose:hover,
  .kill:hover {
    background: var(--hover);
    color: var(--fg);
  }
  .current {
    color: var(--accent);
  }
  .tab-label {
    font-size: 12px;
    gap: 7px;
    height: 100%;
  }
  .kill {
    height: 18px;
    width: 18px;
    border-radius: 5px;
  }
  .choose {
    position: relative;
    display: grid;
    place-items: center;
    color: var(--sub);
    border-radius: 5px;
    width: 20px;
    height: 28px;
    flex-shrink: 0;
  }
  .choose select {
    position: absolute;
    inset: 0;
    opacity: 0;
    cursor: pointer;
    padding: 0;
  }
  .choose:focus-within {
    outline: 2px solid var(--color-focus);
  }
  .context {
    gap: 11px;
    padding: 5px 17px 3px;
    color: var(--muted);
    font-size: 11.5px;
    min-height: 26px;
    white-space: nowrap;
  }
  .environment {
    color: var(--sub);
  }
  .accent {
    color: var(--accent);
  }
  .context .link {
    font-size: 11.5px;
  }
  .surface {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    padding: 4px 8px 8px 16px;
  }
  .viewport {
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .ended {
    color: var(--sub);
    padding-top: 5px;
    gap: 10px;
    font-size: 12px;
    overflow: auto;
    max-height: 70px;
    overflow-wrap: anywhere;
    user-select: text;
  }
  .ended button {
    flex-shrink: 0;
  }
  .hidden {
    display: none;
  }
  .phone-keys {
    display: flex;
    gap: 3px;
    overflow-x: auto;
    flex-shrink: 0;
    padding: 4px 8px;
    scrollbar-width: none;
  }
  .phone-keys button {
    flex: 1 0 auto;
    min-width: 32px;
    height: 34px;
    padding-inline: 5px;
    font-size: 12px;
    background: var(--side);
    color: var(--sub);
    touch-action: manipulation;
  }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    .toolbar {
      padding-inline: 6px;
      gap: 0;
    }
    .toolbar .icon,
    .toolbar .choose {
      width: 32px;
      min-width: 32px;
    }
    .toolbar .tab-list {
      flex: 1;
    }
    .toolbar .grow,
    .toolbar .choose {
      display: none;
    }
    .terminal:not(.full) {
      height: clamp(170px, var(--pane-height), calc(var(--screen) * 0.55));
    }
    .surface {
      padding: 4px 5px 5px 8px;
    }
  }
</style>
