<script lang="ts">
  import {
    ArrowRight, Box, ChevronDown, ChevronRight, FolderOpen, Laptop, LoaderCircle,
    MonitorSmartphone, Plus, RefreshCw, Search, Smartphone, WifiOff,
  } from '@lucide/svelte';
  import { devices as link } from '../lib/devices.svelte.ts';
  import { ws } from '../lib/workspace.svelte.ts';
  import { basename } from '../lib/types.ts';
  import { quickChats } from '../lib/mobile-chats.ts';
  import { vmState } from '../lib/mobile-vm.ts';
  import ChatMark from './ChatMark.svelte';
  import MobileSky from './MobileSky.svelte';

  let { starting, devices, folder, providers, projects, search, linux }: {
    starting: boolean;
    devices: () => void;
    folder: () => void;
    providers: () => void;
    projects: () => void;
    search: () => void;
    linux: () => void;
  } = $props();
  const vm = $derived(vmState(ws.runtimes));
  const peer = $derived(link.device);
  const peers = $derived(link.state?.devices.filter((p) => p.via && p.remote).slice(0, 3) ?? []);
  const busy = $derived(link.selecting || link.waiting || (link.indexing && !link.list.length));
  const enabled = $derived(link.state?.settings.enabled);
  const preview = $derived(quickChats(link.list, link.lastChatId));
  const count = $derived(link.list.reduce((sum, p) => sum + p.chats.length, 0));
  const browse = $derived(!!(peer && link.grant && !link.chatId && link.list.length));
  const scene = $derived(starting ? 'start' : browse ? 'browse' : peer ? 'peer' : ws.local ? 'local' : 'home');
</script>

<section class="home" class:browse>
  {#if !browse}<MobileSky />{/if}
  {#key scene}
    <div class="choices">
      {#if starting}
        <p role="status"><LoaderCircle class="spin" size={18} />Запускаем Axiom²…</p>
      {:else if peer}
        {#if browse}
          <div class="heading">
            <h1>Чаты устройства</h1>
            <button class="icon" aria-label="Поиск чатов" onclick={search}><Search size={20} /></button>
          </div>
          <button class="route directory" onclick={projects}>
            <MobileSky compact paused />
            <span>
              <strong>Все проекты <ChevronRight size={17} /></strong>
              <small>
                {#if !enabled}Сеть выключена
                {:else if !peer.via}Восстанавливаем связь…
                {:else if link.selecting}Открываем чат…
                {:else if link.recovering}Обновляем список…
                {:else}Проектов: {link.list.length} · Чатов: {count}{/if}
                {#if busy || link.indexing}<LoaderCircle class="spin" size={14} />{/if}
              </small>
            </span>
          </button>
          {#if !enabled}
            <button class="secondary" onclick={devices}><MonitorSmartphone size={17} />Настроить сеть</button>
          {:else if !peer.via || link.problem}
            <button class="secondary" onclick={() => link.reconnect()}><RefreshCw size={17} />Повторить</button>
          {/if}
          {#if preview.length}
            <h3>Быстрый доступ</h3>
            {#each preview as {project, chat}}
              <button class="entry" disabled={!link.available} onclick={() => link.open(project.id, chat.id, chat.file)}>
                <ChatMark state={chat.indicator} size={19} />
                <span class="grow">
                  <span class="ellipsis">{chat.title || 'Новый чат'}</span>
                  <small class="ellipsis">
                    {#if chat.id === link.lastChatId}<em>Последний · </em>{/if}{project.name}
                  </small>
                </span>
                <ChevronRight size={16} />
              </button>
            {/each}
          {:else if link.grant === 2}
            <h3>Начать чат в проекте</h3>
            {#each link.list.slice(0, 6) as project}
              <button class="entry" disabled={!link.available} onclick={() => link.open(project.id, undefined, undefined, true)}>
                <FolderOpen size={19} /><span class="grow ellipsis">{project.name}</span><Plus size={19} />
              </button>
            {/each}
          {/if}
          {#if count > preview.length || link.list.length > 6}
            <button class="show-all" onclick={projects}>Все проекты и чаты <ArrowRight size={17} /></button>
          {/if}
        {:else}
          <h1>{peer.name}</h1>
          <p role="status">
            {#if !peer.via}<WifiOff size={16} />{enabled ? 'Восстанавливаем связь…' : 'Сеть выключена'}
            {:else if !peer.remote}Доступ не выдан
            {:else if busy}<LoaderCircle class="spin" size={16} />{link.chatId || link.selecting ? 'Открываем чат…' : 'Получаем чаты…'}
            {:else if link.limited}Разрешите все проекты на устройстве выполнения.
            {:else if peer.remote === 1}Нет открытых чатов для просмотра.
            {:else if !link.problem}В этом профиле пока нет доступных проектов.{/if}
          </p>
          {#if link.folders || link.list.length}
            <button class="primary" onclick={projects}><FolderOpen size={18}/>{link.list.length ? 'Чаты устройства' : 'Открыть проект'}</button>
          {/if}
          {#if enabled && (!peer.via || (peer.remote && (!busy || link.problem)))}
            <button class="secondary" onclick={() => link.reconnect()}><RefreshCw size={16} />{peer.via ? 'Обновить' : 'Повторить'}</button>
          {/if}
          <button class="secondary" onclick={devices}><MonitorSmartphone size={18} />Устройства</button>
        {/if}
      {:else if !ws.local}
        <h1>{peers.length ? 'Продолжить работу' : 'Где запустить Pi?'}</h1>
        <p>{peers.length ? 'Выберите устройство, чтобы открыть чаты.' : 'Подключите компьютер или работайте прямо на телефоне.'}</p>
        {#each peers as p (p.key)}
          <button class="route" onclick={() => link.choose(p.key)}>
            <Laptop size={23} />
            <span class="grow"><span class="ellipsis">{p.name}</span><small>{p.remote === 2 ? 'Управление Pi' : 'Только просмотр'} · {p.via}{p.quiet ? ' · Нет ответа' : p.ms ? ` · ${p.ms} мс` : ''}</small></span>
            <ArrowRight size={19} />
          </button>
        {:else}
          <button class="primary" onclick={devices}><MonitorSmartphone size={20} />Подключить устройство<ArrowRight size={18} /></button>
        {/each}
        {#if import.meta.env.VITE_NETWORK_ONLY !== '1'}
        <button class="secondary local-pi" onclick={linux}>
          {#if ws.runtimes.starting}<LoaderCircle class="spin" size={19} />{:else}<Smartphone size={19} />{/if}
          <span class="grow">Локальный Pi
            {#if ws.runtimes.android}<small class:problem={!!vm.error}>{vm.title}{vm.percent !== undefined ? ` · ${vm.percent}%` : ''}</small>{/if}
          </span>
          <ChevronRight size={18} />
        </button>
        {/if}
      {:else}
        <h1>С чего начнём?</h1>
        <p>{ws.runtimes.android ? 'Создайте проект в Linux или откройте существующий.' : 'Откройте папку проекта для работы с Pi.'}</p>
        {#if ws.recent.length}
          <button class="route" onclick={() => ws.connect(ws.recent[0])}>
            <FolderOpen size={22} /><span class="grow">Продолжить<small class="ellipsis">{basename(ws.recent[0])}</small></span><ArrowRight size={18} />
          </button>
          {#if ws.recent.length > 1}
            <button class="show-all" onclick={projects}>Все проекты · {ws.recent.length} <ChevronDown size={16}/></button>
          {/if}
        {/if}
        <button class="primary" onclick={folder}><FolderOpen size={18} />{ws.runtimes.android ? 'Создать проект' : 'Открыть проект'}</button>
        <button class="secondary" onclick={providers}><Box size={18} />Подключить модель</button>
        <small>Pi может менять файлы и выполнять команды. Открывайте только доверенные проекты.</small>
      {/if}
    </div>
  {/key}
</section>

<style>
  .home {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    overflow: auto;
    overscroll-behavior: contain;
    padding-bottom: clamp(16px, 5cqh, 40px);
  }
  .home:not(.browse) > :global(.summit) { flex-shrink: 1; min-height: min(60vw, 29cqh); }
  .choices {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 11px;
    padding: 0 clamp(16px, 5.5vw, 26px);
    width: min(100%, 480px);
    margin: auto;
    position: relative;
    text-align: center;
    overflow-wrap: anywhere;
  }
  h1 { font-size: clamp(21px, 6.35vw, 29px); }
  p {
    align-self: center;
    max-width: 34ch;
    font-size: 15px;
    line-height: 1.48;
    text-wrap: balance;
    margin-bottom: clamp(4px, 2cqh, 15px);
    color: var(--muted);
  }
  p :global(svg) { vertical-align: -3px; margin-right: 7px; }
  .choices > button {
    min-height: 54px;
    font-size: 16px;
    border-radius: 17px;
    gap: 12px;
    white-space: normal;
  }
  .choices > .primary { padding-inline: 8px; gap: 9px; }
  .choices > .local-pi { text-align: left; padding: 11px 16px; }
  .local-pi small { color: var(--muted); }
  .local-pi .problem { color: var(--danger); }
  .choices > .show-all { min-height: 44px; color: var(--accent); font-size: 14px; }
  .route, .entry {
    text-align: left;
    color: var(--fg);
    padding: 14px 16px;
    font-weight: 575;
  }
  .route { border: 1px solid var(--tint-edge); background: var(--tint); }
  .route :global(svg), .entry :global(svg:first-child), em { color: var(--accent); font-style: normal; }
  .choices .entry { padding: 12px 4px; border-bottom: 1px solid var(--line); border-radius: 0; }
  .choices .entry:active { background: var(--hover); }
  .entry :global(svg:last-child) { color: var(--muted); }
  .ellipsis, small { display: block; }
  small { font-size: 13px; font-weight: 435; line-height: 1.5; margin-top: 3px; }
  .browse .choices { margin-top: 12px; text-align: left; gap: 2px; width: min(100%, 600px); }
  .heading { display: flex; align-items: center; justify-content: space-between; margin-bottom: 13px; }
  .heading h1 { font-size: clamp(19px, 5.5vw, 25px); }
  .heading .icon { width: 44px; height: 44px; color: var(--fg); background: var(--side); }
  .choices .directory {
    position: relative;
    overflow: clip;
    justify-content: flex-start;
    min-height: 95px;
    border-color: var(--line);
    background: var(--writing);
    margin-bottom: 9px;
  }
  .directory > span { position: relative; max-width: 65%; }
  .directory strong, .directory small { display: flex; align-items: center; gap: 6px; }
  .directory strong { font-weight: 600; }
  .directory small { color: var(--sub); }
  .browse .secondary { margin-top: 8px; }
  h3 { margin: 13px 0 2px; color: var(--muted); font-weight: 500; font-size: 14px; }
  @media (prefers-reduced-motion: no-preference) {
    .choices { animation: ink-up 300ms var(--ease-out); }
    .choices > button { animation: arrive 300ms var(--ease-out) 45ms backwards; }
    .choices > button:nth-of-type(2) { animation-delay: 75ms; }
    .choices > button:nth-of-type(n+3) { animation-delay: 105ms; }
  }
  @keyframes arrive { from { opacity: 0; transform: translateY(13px); } }
  @container (height < 510px) {
    .choices, .browse .choices { margin-top: 14px; gap: 6px; }
    .choices > button { min-height: 46px; }
    p { margin-bottom: 4px; }
  }
  @container (width < 365px) {
    .choices > button { font-size: 15px; }
    .choices .primary { gap: 6px; }
    .directory small { font-size: 12px; }
  }
</style>
