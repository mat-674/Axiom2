<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    ArrowRight,
    Box,
    ChevronDown,
    ChevronRight,
    CircleAlert,
    CornerDownRight,
    FileSearch,
    Folder,
    FolderOpen,
    FolderPlus,
    GitPullRequest,
    LoaderCircle,
    Menu,
    MessageSquare,
    Moon,
    Network,
    PanelLeftClose,
    PanelLeftOpen,
    Plus,
    Puzzle,
    RotateCw,
    Search,
    Settings2,
    SquarePen,
    SquareTerminal,
    Sun,
    Terminal,
    X,
  } from '@lucide/svelte';
  import { ws } from './lib/workspace.svelte.ts';
  import { applyFonts } from './lib/typography.svelte.ts';
  import { foldAway, moveDock, railChange, selection, settleInterface, sweep } from './lib/motion.ts';
  import { panel, toggleTerminal, resetTerminal } from './lib/terminal.svelte.ts';
  import { basename } from './lib/types.ts';
  import Settings from './components/Settings.svelte';
  import { dialogs } from './components/Modal.svelte';
  import SidebarRow from './components/SidebarRow.svelte';
  import Question from './components/Question.svelte';
  import Composer from './components/Composer.svelte';
  import Signature from './components/Signature.svelte';
  import Universe from './components/Universe.svelte';
  import Thread from './components/Thread.svelte';
  import TokenUsage from './components/TokenUsage.svelte';

  let collapsed = $state(false);
  let sliding = $state(false);
  let shell: HTMLDivElement;
  let lastRail = false;
  $effect.pre(() => {
    if (collapsed === lastRail) return;
    const hide = (lastRail = collapsed);
    sliding = true;
    railChange(shell, hide, () => {
      if (collapsed === hide) sliding = false;
    });
  });
  let light = $state(localStorage.getItem('theme') === 'light');
  let settings = $state<'providers' | 'general' | 'extensions' | 'mcp' | null>(null);
  let query = $state('');
  let showSearch = $state(false);
  let search = $state<HTMLInputElement>();
  let expanded = $state(true);
  // A prompt acknowledgement can precede agent_start. Leave the start page
  // once, on an actual run or message, not on the transient RPC sending flag.
  const empty = $derived(!ws.rows.length && !ws.streaming.length && !ws.running);
  const status = $derived(Object.values(ws.statuses).filter(Boolean).join(' · '));
  const current = $derived(ws.sessions.filter((s) => s.title.toLowerCase().includes(query.toLowerCase())));
  const shortcuts = [
    {
      title: 'Разобрать проект',
      icon: FileSearch,
      prompt: 'Изучи структуру проекта и объясни, как здесь всё устроено. Пока не вноси изменений.',
    },
    {
      title: 'Проверить изменения',
      icon: GitPullRequest,
      prompt: 'Проведи ревью текущих изменений в Git. Укажи возможные ошибки и недостающие тесты.',
    },
    { title: 'Найти ошибку', icon: Terminal, prompt: 'Помоги найти и исправить ошибку: ' },
  ];
  // Follow the existing form between its two real positions. The DOM settles
  // immediately; no copy of the input, cursor, or draft is drawn in transit.
  let dock = $state<HTMLDivElement>();
  let last: { form: HTMLElement; empty: boolean } | undefined;
  $effect.pre(() => {
    const form = dock?.querySelector<HTMLElement>('.compose');
    const prev = last;
    last = form ? { form, empty } : undefined;
    if (form && prev?.form === form && prev.empty !== empty) {
      void moveDock(form, !empty).then((glide) => {
        if (glide) glide.id = 'composer:travel';
      });
    }
  });
  $effect(() => {
    if (!ws.switching) return;
    return () => {
      void tick().then(() => {
        if (document.activeElement === document.body && !ws.switching) {
          dock?.querySelector('textarea')?.focus({ preventScroll: true });
        }
      });
    };
  });
  let changingLight: ViewTransition | undefined;
  let requestedLight: boolean | undefined;
  let themeSwitch: HTMLButtonElement;
  // Named View Transition layers are not hit-tested until their snapshots
  // retire. A second press on the switch must still reach that same control.
  function interruptLight(event: PointerEvent) {
    if (
      !changingLight ||
      event.target !== shell ||
      event.button ||
      !event.isPrimary ||
      themeSwitch.closest('[inert]')
    )
      return;
    const box = themeSwitch.getBoundingClientRect();
    if (
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom
    ) {
      event.preventDefault();
      themeSwitch.focus({ preventScroll: true });
      themeSwitch.click();
    } else changingLight.skipTransition();
  }
  function toggleTheme() {
    // Multiple clicks can arrive before Chrome takes the first snapshot.
    // Keep the latest intent, never enqueue a second sweep over the first.
    requestedLight = !(requestedLight ?? light);
    const switchMode = () => {
      if (requestedLight === undefined) return;
      light = requestedLight;
      requestedLight = undefined;
      localStorage.setItem('theme', light ? 'light' : 'dark');
      return tick();
    };
    if (
      changingLight ||
      !document.startViewTransition ||
      matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      changingLight?.skipTransition();
      void switchMode();
      return;
    }
    // The old view freezes while the new one stays live. Land any moving
    // panels first so the two sides of the ridge agree on their position.
    settleInterface();
    const change = (changingLight = document.startViewTransition(switchMode));
    // Skipping a pending capture rejects ready even though the state commits.
    void change.ready.catch((error) => {
      if (error.name !== 'AbortError') throw error;
    });
    void change.finished.finally(() => {
      if (changingLight === change) changingLight = undefined;
    });
  }
  const providers = () => (settings = 'providers');
  async function newChat() {
    if (ws.busy) return;
    if (!ws.ready) {
      await ws.chooseFolder();
      return;
    }
    query = '';
    expanded = true;
    await ws.switchChat();
  }
  async function focusSearch() {
    collapsed = false;
    expanded = true;
    showSearch = true;
    await tick();
    search?.focus();
  }
  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || document.querySelector('dialog[open]:not([inert])')) return;
    if (event.ctrlKey && event.code === 'Backquote' && !event.altKey) {
      event.preventDefault();
      if (!event.repeat) toggleTerminal();
      return;
    }
    if (event.target instanceof Element && event.target.closest('.xterm')) return;
    if (event.key === 'Escape') {
      if (showSearch) {
        showSearch = false;
        query = '';
      } else if (ws.running) void ws.abort();
      return;
    }
    if (!event.ctrlKey && !event.metaKey) return;
    switch (event.code) {
      case 'KeyN':
        event.preventDefault();
        void newChat();
        break;
      case 'KeyO':
        event.preventDefault();
        void ws.chooseFolder();
        break;
      case 'KeyK':
        event.preventDefault();
        void focusSearch();
        break;
      case 'KeyB':
        event.preventDefault();
        collapsed = !collapsed;
        break;
      case 'Comma':
        event.preventDefault();
        settings = 'general';
        break;
    }
  }
  function time(ms: number) {
    const diff = Math.max(0, Date.now() - ms);
    if (diff < 60000) return 'сейчас';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} мин`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} ч`;
    return new Date(ms).toLocaleDateString('ru', { month: 'short', day: 'numeric' });
  }
  $effect.pre(applyFonts);
  onMount(() => {
    void ws.init();
  });
</script>

<svelte:window
  onkeydown={keydown}
  onpointerdown={interruptLight}
  ondragover={(event) => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  }}
  ondrop={(event) => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  }}
/>
<div class="shell" class:light class:collapsed class:sliding bind:this={shell}>
  <Universe
    {light}
    reading={!empty && !!ws.cwd}
    covered={dialogs.size > 0 || (panel.visible && panel.maximized)}
  />
  {#if !collapsed || sliding}
    <aside class="sidebar" inert={collapsed}>
      <div class="brand">
        <img src="/axiom.svg" width="27" height="27" alt="" /><span>Axiom<sup>2</sup></span>
        <div class="grow"></div>
        <button
          title="Свернуть панель · Ctrl+B"
          class="icon"
          aria-label="Свернуть панель"
          onclick={() => (collapsed = true)}
        >
          <PanelLeftClose size={17} />
        </button>
      </div>
      <nav use:sweep>
        <button class="new" disabled={ws.busy} onclick={newChat}>
          <SquarePen size={16} /> Новый чат <kbd>Ctrl N</kbd>
        </button>
        <button disabled={ws.busy} onclick={() => ws.chooseFolder()}>
          <FolderPlus size={16} /> Открыть папку <kbd>Ctrl O</kbd>
        </button>
        {#if showSearch}
          <div class="search">
            <Search size={15} /><input
              aria-label="Поиск чатов"
              placeholder="Поиск чатов"
              bind:this={search}
              bind:value={query}
            /><button
              class="icon"
              aria-label="Закрыть поиск"
              onclick={() => {
                query = '';
                showSearch = false;
              }}
            >
              <X size={14} />
            </button>
          </div>
        {:else if ws.cwd}
          <button onclick={focusSearch}><Search size={16} /> Поиск чатов <kbd>Ctrl K</kbd></button>
        {/if}
      </nav>
      <div class="projects">
        <div class="section-title">
          Проекты<button
            class="icon"
            aria-label="Добавить проект"
            disabled={ws.busy}
            onclick={() => ws.chooseFolder()}
          >
            <Plus size={15} />
          </button>
        </div>
        {#if ws.cwd}
          <SidebarRow
            item={ws.cwd}
            onclick={() => (expanded = !expanded)}
            onremove={() => {
              query = '';
              showSearch = false;
              expanded = true;
            }}
          >
            {#if expanded}<ChevronDown size={13} />{:else}<ChevronRight size={13} />{/if}<FolderOpen
              size={16}
            /><span class="ellipsis">{basename(ws.cwd)}</span>
          </SidebarRow>
          {#if expanded}
            <div class="tree" use:selection={ws.file}>
              {#if !query && !ws.sessions.some((s) => s.file === ws.file)}
                {#if ws.rows.length || ws.running || ws.sending}
                  <div class="current chat ellipsis">{ws.title}</div>
                {:else if ws.hasDraft}
                  <SidebarRow item={null} onclick={() => document.getElementById('prompt')?.focus()}>
                    <span class="ellipsis">Черновик</span>
                  </SidebarRow>
                {/if}
              {/if}
              {#each current as session (session.file)}
                <SidebarRow item={session} onclick={() => ws.switchChat(session.file)}>
                  <span class="ellipsis grow">{session.title}</span><small>{time(session.modified)}</small>
                </SidebarRow>
              {:else}{#if query}<p>Ничего не найдено</p>{/if}{/each}
            </div>
          {/if}
        {/if}
        {#each ws.recent.filter((path) => path !== ws.cwd) as path}
          <SidebarRow
            item={path}
            onclick={() => {
              expanded = true;
              query = '';
              ws.connect(path);
            }}
          >
            <ChevronRight size={13} /><Folder size={16} /><span class="ellipsis">{basename(path)}</span>
          </SidebarRow>
        {/each}
        {#if !ws.recent.length && !ws.cwd}
          <div class="no-projects">
            <CornerDownRight size={14} />
            <p>Здесь появятся папки<br />и история чатов</p>
          </div>
        {/if}
      </div>
      <nav class="bottom" use:sweep>
        <button
          class:terminalActive={panel.visible}
          aria-pressed={panel.visible}
          aria-label="Терминал"
          onclick={toggleTerminal}
        >
          <SquareTerminal size={16} /> Терминал {#if panel.count}<span
              class="term-count"
              class:marked={panel.dirty}
            >
              {panel.count}
            </span>{/if}<kbd>Ctrl `</kbd>
        </button>
        <button onclick={providers}><Box size={16} /> Провайдеры</button>
        <button onclick={() => (settings = 'extensions')}><Puzzle size={16} /> Расширения</button>
        <button onclick={() => (settings = 'general')}>
          <Settings2 size={16} /> Настройки <kbd>Ctrl ,</kbd>
        </button>
      </nav>
    </aside>
  {/if}
  <main>
    <header>
      {#if collapsed}<button
          class="icon"
          title="Раскрыть панель · Ctrl+B"
          aria-label="Раскрыть панель"
          onclick={() => (collapsed = false)}
        >
          <PanelLeftOpen size={18} />
        </button>{/if}
      {#if ws.cwd}
        <button class="crumb" title={ws.cwd} disabled={ws.busy} onclick={() => ws.chooseFolder()}>
          <Folder size={15} /><span class="ellipsis">{basename(ws.cwd)}</span>
        </button><ChevronRight size={13} />{#key ws.title}<span class="ellipsis title">{ws.title}</span>{/key}
      {:else}<span class="title">Рабочая область</span>{/if}
      <div class="grow"></div>
      {#if collapsed}<button
          class="icon"
          aria-pressed={panel.visible}
          title="Терминал · Ctrl+`"
          aria-label="Терминал"
          onclick={toggleTerminal}
        >
          <SquareTerminal size={16} />
        </button>{/if}
      {#if ws.cwd}
        <button
          class="icon"
          title="MCP и индекс проекта"
          aria-label="MCP и индекс проекта"
          onclick={() => (settings = 'mcp')}
        >
          {#if ws.indexing === ws.cwd}<LoaderCircle class="spin" size={16} />{:else}<Network size={16} />{/if}
        </button>
      {/if}
      <button
        class="status"
        title={`${ws.runtime === 'bundled' ? 'Встроенный Pi' : 'Системный Pi'} · ${ws.profileName}`}
        onclick={() => (settings = 'general')}
      >
        <span class:online={ws.ready} class:pending={ws.connecting}></span>
        {ws.connecting
          ? 'Подключение'
          : ws.ready
            ? 'Pi подключён'
            : ws.runtime === 'system'
              ? 'Системный Pi'
              : 'Встроенный Pi'}
      </button>
      <button
        bind:this={themeSwitch}
        class="icon"
        title="Переключить тему"
        aria-label="Переключить тему"
        onclick={toggleTheme}
      >
        {#if light}<Sun size={16} />{:else}<Moon size={16} />{/if}
      </button>
      {#if collapsed}<button
          class="icon"
          title="Настройки"
          aria-label="Настройки"
          onclick={() => (settings = 'general')}
        >
          <Menu size={17} />
        </button>{/if}
    </header>
    <div
      class="workspace"
      class:covered={panel.visible && panel.maximized}
      inert={panel.visible && panel.maximized}
    >
      {#if ws.error}
        <div class="banner problem">
          <CircleAlert size={16} /><span class="grow">{ws.error}</span>
          {#if ws.cwd && !ws.ready}<button class="ghost compact" onclick={() => ws.connect(ws.cwd, true)}>
              <RotateCw size={13} /> Повторить
            </button>{/if}
          <button class="icon" aria-label="Закрыть ошибку" onclick={() => (ws.error = '')}>
            <X size={15} />
          </button>
        </div>
      {/if}
      {#if !ws.cwd}
        <section class="intro">
          <Signature />
          <h1>С чего начнём?</h1>
          <p>Откройте папку проекта, чтобы начать работу с Pi.</p>
          <div class="start-actions">
            <button class="primary" onclick={() => ws.chooseFolder()}>
              <FolderOpen size={17} /> Открыть проект
            </button>
            <button class="secondary" onclick={providers}><Box size={17} /> Подключить модель</button>
          </div>
          {#if ws.recent.length}
            <button class="last" onclick={() => ws.connect(ws.recent[0])}>
              <MessageSquare size={14} /> Вернуться в {basename(ws.recent[0])}
              <ArrowRight size={13} />
            </button>
          {/if}
        </section>
        <div class="footnote">
          Pi может изменять файлы и выполнять команды. Открывайте только доверенные проекты.
        </div>
      {:else if !ws.switching && (ws.connecting || !ws.ready)}
        <section class="intro">
          {#if ws.connecting}<LoaderCircle class="spin" size={26} />
            <p>Загружаем проект…</p>
          {:else}<h2>Нет соединения с Pi</h2>
            <button class="secondary retry" onclick={() => ws.connect(ws.cwd, true)}>
              <RotateCw size={16} /> Переподключиться
            </button>{/if}
        </section>
      {:else}
        <section class="conversation" class:empty inert={ws.switching}>
          {#if empty}
            <Signature />
            <h1 out:foldAway>Над чем поработаем?</h1>
          {:else}
            {#key ws.file}<Thread />{/key}
          {/if}
          <div class="dock measure" bind:this={dock}>
            <Composer {providers} />
            {#if empty}
              <div class="suggestions" out:foldAway>
                {#each shortcuts as item}
                  <button
                    onclick={() => {
                      ws.draft = item.prompt;
                      document.getElementById('prompt')?.focus();
                    }}
                  >
                    <item.icon size={14} />{item.title}
                  </button>
                {/each}
              </div>
            {/if}
          </div>
        </section>
        <div class="footnote">
          {#if ws.usage || ws.stats.tokens?.total}
            <TokenUsage usage={ws.usage} stats={ws.stats} />
          {:else if !status}
            <div class="ellipsis">
              {ws.model
                ? `${ws.providerName(ws.model.provider)} · ${ws.model.id}`
                : 'Выберите модель или добавьте своего провайдера'}
            </div>
          {/if}
          {#if status}<div class="ellipsis">{status}</div>{/if}
        </div>
      {/if}
    </div>
    {#if panel.loaded}
      {#await import('./components/TerminalPanel.svelte') then loaded}
        <loaded.default {light} />
      {:catch}
        <button class="problem" onclick={resetTerminal}>Не удалось загрузить терминал. Закрыть</button>
      {/await}
    {/if}
  </main>
  {#if settings}{#key settings}<Settings
        initial={settings}
        close={() => (settings = null)}
        {light}
        {toggleTheme}
      />{/key}{/if}
  {#if ws.dialogs.length}{#key ws.dialogs[0].id}<Question question={ws.dialogs[0]} />{/key}{/if}
  {#if ws.toast && !settings}<div class="toast" role="status">{ws.toast}</div>{/if}
</div>
