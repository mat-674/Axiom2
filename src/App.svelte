<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { onBackButtonPress } from '@tauri-apps/api/app';
  import {
    ArrowLeft,
    ArrowRight,
    ArrowUpRight,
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
    MonitorSmartphone,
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
  import { foldAway, menuSlide, moveDock, phone, railChange, selection, settleInterface, sweep, swipeAway } from './lib/motion.ts';
  import { panel, toggleTerminal, resetTerminal } from './lib/terminal.svelte.ts';
  import { basename } from './lib/types.ts';
  import Modal, { dialogs } from './components/Modal.svelte';
  import Devices from './components/Devices.svelte';
  import Remote from './components/Remote.svelte';
  import Connection from './components/Connection.svelte';
  import MobileHome from './components/MobileHome.svelte';
  import MobileSky from './components/MobileSky.svelte';
  import { devices as link, needsReview, transferLabel } from './lib/devices.svelte.ts';
  import { vmState } from './lib/mobile-vm.ts';
  import './mobile.css';
  import SidebarRow from './components/SidebarRow.svelte';
  import Question from './components/Question.svelte';
  import Composer from './components/Composer.svelte';
  import Signature from './components/Signature.svelte';
  import Universe from './components/Universe.svelte';
  import TokenUsage from './components/TokenUsage.svelte';

  let narrow = $state(phone.matches);
  let starting = $state(true);
  let collapsed = $state(phone.matches);
  const menuOpen = $derived(narrow && !collapsed);
  let projectName = $state('');
  const remote = $derived(!!link.selected);
  const vm = $derived(vmState(ws.runtimes));
  const device = $derived(link.device);
  const canCreate = $derived(remote ? link.grant >= 2 && !!link.list.length : ws.local);
  const blocked = $derived(ws.changing || (remote && !link.available));
  const inChat = $derived(!!link.chatId || link.selecting);
  const attention = $derived(link.attention);
  const incoming = $derived(link.transfers.find(needsReview));
  let showLinux = $state(false);
  function closeSearch() {
    query = '';
    showSearch = false;
  }
  function closeRail() {
    if (!narrow) return;
    collapsed = true;
    closeSearch();
  }
  function dismissMenu() {
    if (showSearch) closeSearch();
    else closeRail();
  }
  function openSettings(section: 'general' | 'providers' | 'extensions') {
    closeRail();
    settings = section;
  }
  function returnHere() {
    link.local();
    closeRail();
  }
  function backToParent() {
    if (inChat) link.browse();
    else returnHere();
  }
  function devices() {
    showLinux = false;
    ws.devicesOpen = true;
    closeRail();
  }
  function localPi() {
    if (!ws.runtimes.android) return openSettings('general');
    devices();
    showLinux = true;
  }
  $effect(() => {
    if (!ws.devicesOpen) showLinux = false;
  });
  function folder() {
    if (remote) {
      devices();
      return;
    }
    closeRail();
    void ws.chooseFolder();
  }
  function terminal() {
    if (remote || !ws.local) {
      devices();
      return;
    }
    closeRail();
    toggleTerminal();
  }
  function createProject() {
    const name = projectName.trim();
    if (!name || name === '.' || name === '..' || /[\\/:]/.test(name)) return;
    ws.projectPicker = false;
    projectName = '';
    void ws.connect('/work/projects/' + name);
  }
  let sliding = $state(false);
  let shell: HTMLDivElement;
  let lastRail = false;
  $effect.pre(() => {
    if (narrow) {
      lastRail = collapsed;
      sliding = false;
      return;
    }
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
  const chat = $derived(remote ? link.chat : ws.active);
  // A worker can be serving another device or in the middle of a turn.
  // Refresh only idle workers, one catalog operation per worker at a time.
  // Cold starts already read the latest profile and proxy route.
  $effect(() => {
    const revision = ws.proxyRevision;
    const added = ws.addedProvider;
    if ((!revision && !added) || ws.changing) return;
    for (const project of ws.projects) {
      for (const worker of project.chats) {
        if (worker.addedProvider === added && worker.proxyRevision === revision) continue;
        if (worker.ready && !worker.busy)
          void worker.refreshCatalog(worker.addedProvider !== added ? 'providers' : 'proxy');
      }
    }
  });
  // Load Markdown on the first conversation, before the first send gesture.
  let Thread = $state.raw<typeof import('./components/Thread.svelte').default>();
  let loadFailed = $state(false);
  $effect(() => {
    if (!chat || Thread) return;
    void import('./components/Thread.svelte').then(
      (module) => (Thread = module.default),
      () => (loadFailed = true),
    );
  });
  const empty = $derived(!chat?.rows.length && !chat?.streaming.length && !chat?.running);
  let launchSeconds = $state(0);
  $effect(() => {
    const start = chat?.mobileStart;
    if (!start) return;
    const tick = () => (launchSeconds = Math.max(0, Math.floor((Date.now() - start) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => clearInterval(timer);
  });
  const status = $derived(
    Object.values(chat?.statuses ?? {})
      .filter(Boolean)
      .join(' · '),
  );
  const folders = $derived(
    ws.recent.map((path) => ({ path, project: ws.projects.find((p) => p.cwd === path) })),
  );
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
    if (!narrow && form && prev?.form === form && prev.empty !== empty) {
      void moveDock(form, !empty).then((glide) => {
        if (glide) glide.id = 'composer:travel';
      });
    }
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
      narrow ||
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
  const providers = () => {
    if (remote) {
      ws.notify('Провайдеры настраиваются на устройстве выполнения.');
      return;
    }
    openSettings('providers');
  };
  function newChat() {
    closeRail();
    if (remote) {
      if (blocked) return;
      const project = link.project ?? link.list[0];
      if (project && device?.remote && device.remote >= 2)
        void link.open(project.id, undefined, undefined, true);
      return;
    }
    if (ws.changing) return;
    if (!ws.project) return ws.chooseFolder();
    query = '';
    const previous = chat;
    void ws.switchChat(ws.project);
    // New editors focus on mount. A slow connection must not steal focus back.
    if (!narrow && ws.active === previous) document.getElementById('prompt')?.focus({ preventScroll: true });
  }
  async function focusSearch() {
    collapsed = false;
    if (ws.project) ws.project.expanded = true;
    showSearch = true;
    await tick();
    search?.focus();
  }
  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || document.querySelector('dialog[open]:not([inert])')) return;
    if (event.ctrlKey && event.code === 'Backquote' && !event.altKey) {
      event.preventDefault();
      if (!event.repeat) terminal();
      return;
    }
    if (event.target instanceof Element && event.target.closest('.xterm')) return;
    if (event.key === 'Escape') {
      if (menuOpen) dismissMenu();
      else if (showSearch) closeSearch();
      else if (chat?.running) void chat.abort();
      return;
    }
    if (!event.ctrlKey && !event.metaKey) return;
    switch (event.code) {
      case 'KeyN':
        event.preventDefault();
        if (!event.repeat) void newChat();
        break;
      case 'KeyO':
        event.preventDefault();
        folder();
        break;
      case 'KeyK':
        event.preventDefault();
        void focusSearch();
        break;
      case 'KeyB':
        event.preventDefault();
        if (menuOpen) closeRail();
        else collapsed = !collapsed;
        break;
      case 'Comma':
        event.preventDefault();
        openSettings('general');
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
  // Use the smallest actual viewport, not a keyboard height subtracted from
  // a WebView which Android may already have resized. Native bounds are px.
  $effect(() => {
    const view = window.visualViewport;
    if (!narrow) return;
    const reset = () => {
      shell.style.removeProperty('--view-height');
      shell.style.removeProperty('--view-top');
    };
    const fit = () => {
      if (view && Math.abs(view.scale - 1) > 0.01) return reset();
      const native = (window as Window & { __axiomBounds?: number[] }).__axiomBounds;
      const scale = window.devicePixelRatio || 1;
      let height = Math.min(window.innerHeight, view?.height || window.innerHeight);
      // Ignore a stale packet from before a rotation or split-screen change.
      if (native && native[1] > 0 && Math.abs(native[0] / scale - innerWidth) < 3)
        height = Math.min(height, native[1] / scale);
      if (!height) return reset();
      shell.style.setProperty('--view-height', `${height}px`);
      shell.style.setProperty(
        '--view-top',
        `${Math.max(0, Math.min(view?.offsetTop || 0, innerHeight - height))}px`,
      );
    };
    let frame = 0;
    const schedule = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        fit();
      });
    };
    fit();
    view?.addEventListener('resize', schedule);
    view?.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    window.addEventListener('axiom-viewport', schedule);
    return () => {
      cancelAnimationFrame(frame);
      view?.removeEventListener('resize', schedule);
      view?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('axiom-viewport', schedule);
      reset();
    };
  });
  // Unregister at the root so Android can background the app normally.
  const overlay = $derived(menuOpen || dialogs.size > 0);
  const handleBack = $derived(ws.runtimes.android && (overlay || panel.visible || (narrow && remote)));
  $effect(() => {
    if (!handleBack) return;
    let active = true;
    const listener = onBackButtonPress(() => {
      if (!active) return;
      const dialog = [...dialogs].reverse().find((d) => d.open && !d.inert);
      if (dialog) dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
      else if (menuOpen) dismissMenu();
      else if (dialogs.size) return; // still dismissing the previous sheet
      else if (panel.visible) panel.visible = false;
      else if (narrow && remote) backToParent();
    }).catch(console.warn);
    return () => {
      active = false;
      void listener.then((handle) => handle?.unregister()).catch(console.warn);
    };
  });
  onMount(() => {
    void ws.init().then(() => {
      starting = false;
      return link.start();
    });
    const change = () => {
      narrow = phone.matches;
      collapsed = narrow;
    };
    phone.addEventListener('change', change);
    return () => phone.removeEventListener('change', change);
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
  {#if !narrow}<Universe {light} reading={!empty && !!chat} covered={overlay || (panel.visible && panel.maximized)} />{/if}
  {#if !collapsed || sliding}
    {#if narrow}<button class="rail-shade" tabindex="-1" aria-label="Скрыть панель" onclick={closeRail} transition:menuSlide|global={true}></button>{/if}
    <aside class="sidebar" aria-label="Меню" inert={collapsed} use:swipeAway={closeRail} transition:menuSlide={narrow}>
      <div class="brand">
        <img src="/axiom.svg" width="27" height="27" alt="" /><span>Axiom<sup>2</sup></span>
        <div class="grow"></div>
        {#if narrow}
          <button class="icon" aria-label="Переключить тему" onclick={toggleTheme}>
            {#if light}<Sun size={18} />{:else}<Moon size={18} />{/if}
          </button>
          <button class="icon" aria-label="Закрыть меню" onclick={closeRail}><X size={20} /></button>
        {:else}
          <button
            title="Свернуть панель · Ctrl+B"
            class="icon"
            aria-label="Свернуть панель"
            onclick={() => (collapsed = true)}
          >
            <PanelLeftClose size={17} />
          </button>
        {/if}
      </div>
      <nav class="navigation" use:sweep>
        <button class="device" onclick={devices} title="Устройства">
          <MonitorSmartphone size={16} /><span class="ellipsis">
            {device?.name || 'Устройства'}
          </span>{#if attention}<span
              class="term-count"
            >
              !
            </span>{:else if device}<kbd>{device.via || 'Офлайн'}</kbd>{/if}
          {#if narrow}
            {#if device}<small class:connected={!!device.via}>{device.via || 'Нет связи'}</small>{/if}
            <ChevronRight size={16} />
          {/if}
        </button>
        {#if remote && !narrow}<button onclick={returnHere}>
            <ArrowRight size={16} /> На это устройство
          </button>{/if}
        {#if canCreate && !(narrow && showSearch)}
          <button class="new" disabled={blocked} onclick={newChat}>
            <SquarePen size={16} /> Новый чат <kbd>Ctrl N</kbd>
          </button>
          {#if !remote && !narrow}<button disabled={ws.changing} onclick={folder}>
              <FolderPlus size={16} />
              {ws.runtimes.android ? 'Создать проект' : 'Открыть папку'} <kbd>Ctrl O</kbd>
            </button>{/if}
        {/if}
        {#if showSearch}
          <div class="search">
            <Search size={15} /><input
              aria-label="Поиск чатов"
              placeholder="Поиск чатов"
              bind:this={search}
              bind:value={query}
            /><button class="icon" aria-label="Закрыть поиск" onclick={closeSearch}>
              <X size={14} />
            </button>
          </div>
        {:else if chat || (remote && link.list.length)}
          <button class="find" aria-label="Поиск чатов" onclick={focusSearch}>
            <Search size={17} />{#if !narrow || !canCreate}Поиск чатов <kbd>Ctrl K</kbd>{/if}
          </button>
        {/if}
      </nav>
      <div class="projects">
        {#if remote}<Remote {query} {closeRail} />{:else if ws.local}
          <div class="section-title">
            Проекты<button class="icon" aria-label="Добавить проект" disabled={ws.changing} onclick={folder}>
              {#if narrow}<FolderPlus size={16} />{ws.runtimes.android ? 'Создать' : 'Открыть'}{:else}<Plus
                  size={15}
                />{/if}
            </button>
          </div>
          {#each folders as { path, project } (path)}
            {@const expanded = project && (project.expanded || !!query)}
            <SidebarRow
              {path}
              {project}
              onclick={() => {
                if (project && project === ws.project) project.expanded = !project.expanded;
                else {
                  closeRail();
                  void ws.connect(path);
                }
              }}
              onremove={closeSearch}
              manage={devices}
            >
              {#if expanded}<ChevronDown size={13} /><FolderOpen size={16} />
              {:else}<ChevronRight size={13} /><Folder size={16} />{/if}
              <span class="ellipsis grow">{basename(path)}</span>
            </SidebarRow>
            {#if project && expanded}
              <div class="tree" use:selection={project === ws.project ? chat?.id : undefined}>
                {#each project.entries.filter((s) => s.title
                    .toLowerCase()
                    .includes(query.toLowerCase())) as entry (entry.key)}
                  <SidebarRow
                    {path}
                    {project}
                    {entry}
                    onclick={() => {
                      closeRail();
                      void ws.switchChat(project, entry);
                    }}
                  >
                    <span class="ellipsis grow">{entry.title}</span>
                    {#if entry.session && !entry.chat?.indicator}<small>
                        {time(entry.session.modified)}
                      </small>{/if}
                  </SidebarRow>
                {:else}{#if query}<p>Ничего не найдено</p>{/if}{/each}
                {#if project.more}<button class="link compact" onclick={() => project.list(true)}>
                    Ещё чаты
                  </button>{/if}
              </div>
            {/if}
          {/each}
          {#if !ws.recent.length && !ws.cwd}
            <div class="no-projects">
              <CornerDownRight size={14} />
              <p>Здесь появятся папки<br />и история чатов</p>
            </div>
          {/if}
        {:else}
          {#if narrow && link.state?.devices.length}
            <div class="section-title">Мои устройства</div>
            {#each link.state.devices as peer (peer.key)}
              <button
                class="folder"
                disabled={!peer.via || !peer.remote}
                onclick={() => {
                  closeRail();
                  link.choose(peer.key);
                }}
              >
                <MonitorSmartphone size={16} /><span class="ellipsis grow">{peer.name}</span>
                <small>{!peer.via ? 'Офлайн' : peer.remote ? peer.via : 'Нет доступа'}</small>
              </button>
            {/each}
          {/if}
          <p class="peer-empty">Локальный Pi выключен</p>
        {/if}
      </div>
      <nav class="bottom" use:sweep>
        {#if narrow && remote}
          <button onclick={returnHere}>
            <ArrowRight size={16} /> На это устройство
          </button>
        {:else if !remote && ws.local}
          <button
            class:terminalActive={panel.visible}
            aria-pressed={panel.visible}
            aria-label="Терминал"
            onclick={terminal}
          >
            <SquareTerminal size={16} /> Терминал {#if panel.count}<span
                class="term-count"
                class:marked={panel.dirty}
              >
                {panel.count}
              </span>{/if}<kbd>Ctrl `</kbd>
          </button>
          <button onclick={providers}><Box size={16} /> Провайдеры</button>
          <button onclick={() => openSettings('extensions')}>
            {#if ws.packageTask}<LoaderCircle class="spin" size={16} />{:else}<Puzzle size={16} />{/if} Расширения
          </button>
        {/if}
        <button onclick={() => openSettings('general')}>
          <Settings2 size={16} /> Настройки <kbd>Ctrl ,</kbd>
        </button>
      </nav>
    </aside>
  {/if}
  <main inert={menuOpen} class:reading={!!chat && !empty}>
    <header class:attention>
      {#if narrow}
        {#if remote}
          <button class="icon" aria-label={inChat ? 'К чатам устройства' : 'На это устройство'} onclick={backToParent}>
            <ArrowLeft size={21} />
          </button>
        {:else}
          <button class="icon" aria-label="Открыть меню" disabled={starting} aria-expanded={menuOpen} onclick={() => (collapsed = false)}>
            <Menu size={21} />
          </button>
        {/if}
        {#if remote || ws.cwd}
          <button
            class="context"
            aria-label={remote ? 'Открыть меню' : 'Проекты и чаты'}
            aria-describedby="current-context"
            aria-expanded={menuOpen}
            onclick={() => (collapsed = false)}
          >
            <small class="ellipsis">{remote ? link.project?.name || 'Устройство' : basename(ws.cwd)}</small>
            <span class="context-title" id="current-context">
              <span class="ellipsis">{chat?.title || device?.name || 'Проекты'}</span>
              <ChevronDown size={14} />
            </span>
          </button>
        {:else}<span class="title wordmark">Axiom<sup>2</sup></span>{/if}
      {:else}
        {#if collapsed}<button
            class="icon"
            title="Раскрыть панель · Ctrl+B"
            aria-label="Раскрыть панель"
            onclick={() => (collapsed = false)}
          >
            <PanelLeftOpen size={18} />
          </button>{/if}
        {#if remote}
          <button class="crumb" onclick={devices}>
            <MonitorSmartphone size={15} /><span class="ellipsis">{device?.name}</span>
          </button><ChevronRight size={13} /><span class="ellipsis title">{chat?.title || 'Проекты'}</span>
        {:else if ws.cwd}
          <button class="crumb" title={ws.cwd} disabled={ws.changing} onclick={folder}>
            <Folder size={15} /><span class="ellipsis">{basename(ws.cwd)}</span>
          </button><ChevronRight size={13} />{#key chat?.title}<span class="ellipsis title">
              {chat?.title}
            </span>{/key}
        {:else}<span class="title">Рабочая область</span>{/if}
      {/if}
      {#if !narrow || (!remote && !ws.cwd)}<div class="grow"></div>{/if}
      {#if (collapsed || narrow) && !remote && ws.local && !(narrow && starting)}<button
          class="icon"
          aria-pressed={panel.visible}
          title="Терминал · Ctrl+`"
          aria-label="Терминал"
          onclick={terminal}
        >
          <SquareTerminal size={16} />
        </button>{/if}
      {#if ws.cwd && !remote && !ws.runtimes.android && !narrow}
        <button
          class="icon"
          title="MCP и индекс проекта"
          aria-label="MCP и индекс проекта"
          onclick={() => (settings = 'mcp')}
        >
          {#if ws.indexing === ws.cwd}<LoaderCircle class="spin" size={16} />{:else}<Network size={16} />{/if}
        </button>
      {/if}
      {#if narrow && starting}
        <LoaderCircle class="spin" size={17} />
      {:else if remote}
        {#key link.selected}<Connection open={devices} />{/key}
      {:else if !ws.local || ws.runtimes.android}
        <button class="status" onclick={!attention && ws.runtimes.android && (ws.local || ws.runtimes.starting || vm.error) ? localPi : devices}>
          {#if ws.runtimes.starting || ws.connecting}<LoaderCircle class="spin" size={15} />
          {:else if vm.error}<CircleAlert size={16} />
          {:else if narrow && !ws.local}<MonitorSmartphone size={17} />{:else}<span class:online={ws.local}></span>{/if}
          {ws.runtimes.stopping ? 'Остановка' : ws.runtimes.starting ? vm.percent == null ? 'Запуск…' : `Pi · ${vm.percent}%` : ws.local ? ws.connecting ? 'Запуск Pi' : ws.ready ? 'Pi онлайн' : 'Alpine' : vm.error ? 'Ошибка Pi' : 'Устройства'}
        </button>
      {:else}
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
      {/if}
      {#if narrow && canCreate && (remote ? !!link.project && !!chat : !!ws.cwd)}
        <button class="icon" aria-label="Новый чат" disabled={blocked} onclick={newChat}>
          <SquarePen size={18} />
        </button>
      {/if}
      <button
        bind:this={themeSwitch}
        class="icon"
        hidden={narrow}
        title="Переключить тему"
        aria-label="Переключить тему"
        onclick={toggleTheme}
      >
        {#if light}<Sun size={16} />{:else}<Moon size={16} />{/if}
      </button>
      {#if collapsed && !narrow}<button
          class="icon"
          title="Настройки"
          aria-label="Настройки"
          onclick={() => (settings = 'general')}
        >
          <Menu size={17} />
        </button>{/if}
    </header>
    {#if incoming && !ws.devicesOpen}
      <button class="incoming" onclick={devices}>
        <MonitorSmartphone size={17} /><span class="ellipsis">{transferLabel(incoming)} · {incoming.name} ← {link.state?.devices.find((p) => p.key === incoming?.key)?.name ?? incoming.key.slice(0, 8)}</span><ChevronRight size={16} />
      </button>
    {/if}
    <div
      class="workspace"
      class:covered={panel.visible && panel.maximized}
      inert={panel.visible && panel.maximized}
    >
      {#if remote && (link.problem || chat?.error)}<div class="banner problem">
          <CircleAlert size={16} /><span class="grow">{link.problem || chat?.error}</span>
          {#if !link.problem && chat?.retryDraft && chat.ready && chat.remoteControl}
            <button class="ghost compact" disabled={blocked || chat.busy} onclick={() => chat?.submit()}>
              <RotateCw size={13} /> Продолжить
            </button>
          {/if}
          <button
            class="icon"
            aria-label="Закрыть ошибку"
            onclick={() => {
              link.problem = '';
              if (chat) chat.error = '';
            }}
          >
            <X size={15} />
          </button>
        </div>
      {:else if !remote && ws.error}
        <div class="banner problem">
          <CircleAlert size={16} /><span class="grow">{ws.error}</span>
          {#if chat?.retryDraft && ws.ready}<button class="ghost compact" disabled={chat.busy} onclick={() => chat?.submit()}>
              <RotateCw size={13} /> Продолжить
            </button>
          {:else if chat && !ws.ready}<button class="ghost compact" onclick={() => chat?.focus()}>
              <RotateCw size={13} /> Повторить
            </button>{/if}
          <button class="icon" aria-label="Закрыть ошибку" onclick={() => (ws.error = '')}>
            <X size={15} />
          </button>
        </div>
      {/if}
      {#if narrow && remote && !chat && link.chatId && link.waiting && device?.via && !link.problem}
        <section class="intro opening" role="status">
          <LoaderCircle class="spin" size={24} /><p>Открываем чат…</p>
        </section>
      {:else if narrow && !chat}
        <MobileHome
          {starting}
          {devices}
          {folder}
          {providers}
          projects={() => (collapsed = false)}
          search={focusSearch}
          linux={localPi}
        />
      {:else if remote && !chat}
        <section class="intro">
          <Signature />
          <h1>{device?.name}</h1>
          <p>
            {!device?.via
              ? 'Устройство не в сети'
              : !device.remote
                ? 'Доступ не выдан'
                : link.waiting || (link.indexing && !link.list.length)
                  ? 'Получаем чаты…'
                  : link.list.length
                    ? 'Выберите чат в списке проектов'
                    : link.limited
                      ? 'Разрешите все проекты в настройках доступа на устройстве выполнения.'
                      : device.remote === 1
                        ? 'Нет открытых чатов для просмотра.'
                        : 'В этом профиле пока нет доступных проектов.'}
          </p>
          <div class="start-actions">
            {#if link.list.length || link.folders}<button class="primary" onclick={() => (collapsed = false)}>
                <PanelLeftOpen size={17} />{link.list.length ? 'Чаты устройства' : 'Открыть проект'}
              </button>{/if}
            {#if device?.via && device.remote && (link.problem || !link.list.length)}
              <button class="secondary" onclick={() => link.refresh()}><RotateCw size={16} />Обновить</button>
            {/if}
            <button class="secondary" onclick={devices}>Устройства</button>
          </div>
        </section>
      {:else if !remote && !ws.local}
        <section class="intro">
          <Signature />
          <h1>Где запустить Pi?</h1>
          <p>
            {ws.runtimes.starting
              ? vm.title
              : vm.error || (import.meta.env.VITE_NETWORK_ONLY === '1' ? 'Подключитесь к другому устройству.' : 'Подключитесь к другому устройству или включите локальный Pi.')}
          </p>
          <div class="start-actions">
            <button class="primary" onclick={devices}><MonitorSmartphone size={17} />Устройства</button>
            {#if import.meta.env.VITE_NETWORK_ONLY !== '1'}<button class="secondary" onclick={localPi}>Локальный Pi</button>{/if}
          </div>
        </section>
      {:else if !chat}
        <section class="intro">
          <Signature />
          <h1>С чего начнём?</h1>
          <p>Откройте папку проекта, чтобы начать работу с Pi.</p>
          <div class="start-actions">
            <button class="primary" onclick={folder}>
              <FolderOpen size={17} />
              {ws.runtimes.android ? 'Создать проект' : 'Открыть проект'}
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
      {:else if !chat.ready && (remote || !chat.connecting || chat.saved)}
        <section class="intro">
          {#if chat.connecting}<LoaderCircle class="spin" size={26} />
            {#if chat.mobileStart}
              <p>Открываем историю чата · {launchSeconds} с</p>
              <button class="secondary" onclick={() => chat?.cancelStart()}>Отменить запуск Pi</button>
            {:else}<p>Загружаем проект…</p>{/if}
          {:else}<h2>Нет соединения с Pi</h2>
            <button
              class="secondary retry"
              onclick={() =>
                remote && link.project ? link.open(link.project.id, link.chatId) : chat?.focus()}
            >
              <RotateCw size={16} /> Переподключиться
            </button>{/if}
        </section>
      {:else}
        <section class="conversation" class:empty>
          {#if empty}
            {#if narrow}<MobileSky paused={chat.hasDraft || panel.visible} />{:else}<Signature />{/if}
            <h1 out:foldAway>{narrow && remote && link.grant < 2 ? 'В чате пока нет сообщений' : 'Над чем поработаем?'}</h1>
          {:else if Thread}
            {#key chat.id}<Thread {chat} {narrow} />{/key}
          {:else if loadFailed}
            <div class="intro problem" role="alert">Не удалось загрузить ленту. Перезапустите Axiom2.</div>
          {:else}
            <div class="intro" role="status"><LoaderCircle class="spin" size={24} />Загружаем чат…</div>
          {/if}
          <div class="dock measure" bind:this={dock}>
            {#if remote && link.grant < 2}<p class="remote-readonly">
                Только просмотр
              </p>
            {:else}
              <!-- Android may suspend the connection while its document picker is in front.
                   Keep the file input mounted so the pending selection still has a destination. -->
              {#key chat.id}<Composer {chat} {providers} {narrow} offline={remote && !link.available} />{/key}
              {#if chat.mobileStart}
                <button class="ghost compact" onclick={() => chat?.cancelStart()} aria-label="Отменить запуск Pi">
                  <LoaderCircle class="spin" size={14} /> Запуск Pi · {launchSeconds} с · Отменить
                </button>
              {:else if empty && (!narrow || !chat.hasDraft)}
                <div class="suggestions" out:foldAway>
                  {#each shortcuts as item}
                    <button
                      onclick={() => {
                        if (chat) chat.draft = item.prompt;
                        document.getElementById('prompt')?.focus();
                      }}
                    >
                      <item.icon size={14} />{item.title}
                      {#if narrow}<ArrowUpRight size={16} />{/if}
                    </button>
                  {/each}
                </div>
              {/if}
            {/if}
          </div>
        </section>
        <div class="footnote">
          {#if chat.usage || chat.stats.tokens?.total}
            <TokenUsage usage={chat.usage} stats={chat.stats} compact={narrow} />
          {:else if !status && (!narrow || !chat.model || chat.connecting)}
            <div class="ellipsis">
              {chat.connecting
                ? 'Подключение…'
                : chat.model
                  ? `${ws.providerName(chat.model.provider)} · ${chat.model.id}`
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
  {#if ws.devicesOpen}<Devices engine={() => (settings = 'general')} {narrow} {showLinux} />{/if}
  {#if ws.projectPicker}<Modal label="Проект в Alpine" close={() => (ws.projectPicker = false)}>
      <form
        class="project-name"
        onsubmit={(e) => {
          e.preventDefault();
          createProject();
        }}
      >
        <h3>Проект в Alpine</h3>
        <label>
          Имя папки в /work/projects<input placeholder="my-project" maxlength="60" bind:value={projectName} />
        </label>
        <button class="primary" disabled={!projectName.trim() || /[\\/:]/.test(projectName)}>
          Создать или открыть
        </button>
        <button type="button" class="ghost" onclick={() => (ws.projectPicker = false)}>Отмена</button>
      </form>
    </Modal>{/if}
  {#if settings}
    {#await import('./components/Settings.svelte') then preferences}
      {#key settings}<preferences.default initial={settings} close={() => (settings = null)} {light} {toggleTheme} {localPi} />{/key}
    {:catch}
      <Modal label="Настройки" close={() => (settings = null)}>
        <button class="problem" onclick={() => (settings = null)}>Не удалось загрузить настройки. Закрыть</button>
      </Modal>
    {/await}
  {/if}
  {#if chat?.dialogs.length && (!remote || (device?.via && device.remote >= 2))}{#key `${chat.id}:${chat.dialogs[0].id}`}<Question
        {chat}
        question={chat.dialogs[0]}
      />{/key}{/if}
  {#if ws.toast && !settings}<div class="toast" role="status">{ws.toast}</div>{/if}
</div>
