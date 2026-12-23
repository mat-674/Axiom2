<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { pageTurn, selection } from '../lib/motion.ts';
  import { version } from '../../package.json';
  import { invoke } from '@tauri-apps/api/core';
  import { confirm } from '@tauri-apps/plugin-dialog';
  import {
    Box,
    Puzzle,
    Settings2,
    X,
    Plus,
    Server,
    Copy,
    Pencil,
    Trash2,
    Sun,
    Moon,
    PlugZap,
  } from '@lucide/svelte';
  import { apis, displayVersion, errorText, type Provider } from '../lib/types.ts';
  import { ws } from '../lib/workspace.svelte.ts';
  import PackageSettings from './PackageSettings.svelte';
  import McpSettings from './McpSettings.svelte';
  import FontSettings from './FontSettings.svelte';
  import EngineSettings from './EngineSettings.svelte';
  import AppUpdate from './AppUpdate.svelte';
  import Modal from './Modal.svelte';
  import ProviderEditor from './ProviderEditor.svelte';
  import ProxySettings from './ProxySettings.svelte';

  type Section = 'providers' | 'extensions' | 'general';
  let {
    initial,
    close,
    light,
    toggleTheme,
    localPi,
  }: { initial: Section | 'mcp'; close: () => void; light: boolean; toggleTheme: () => void; localPi: () => void } = $props();
  let section = $state<Section>(untrack(() => (initial === 'mcp' ? 'extensions' : initial)));
  let mcp = $state(untrack(() => initial === 'mcp'));
  let editor = $state.raw<Provider>();
  let error = $state('');
  const sections = [
    { id: 'providers', title: 'Провайдеры', icon: Box },
    { id: 'extensions', title: 'Расширения', icon: Puzzle },
    { id: 'general', title: 'Общие', icon: Settings2 },
  ] as const;
  const live = $derived(
    [...new Set(ws.models.map((m) => m.provider))].filter(
      (id) => id !== 'axiom-cliproxy' && !ws.providers.some((p) => p.id === id),
    ),
  );
  const editing = $derived(ws.changing || (!ws.runtimes.android && ws.connecting));
  const canAdd = $derived(ws.runtimes.android ? !ws.changing : !ws.busy);
  function manageLinux() {
    close();
    localPi();
  }
  const hide = () => {
    if (!editing) {
      if (editor) editor = undefined;
      else close();
    }
  };
  onMount(() => {
    mcp = initial === 'mcp';
    void navigate(initial === 'mcp' ? 'extensions' : initial);
  });
  async function navigate(id: Section) {
    editor = undefined;
    section = id;
    error = '';
    try {
      if (id === 'providers') await ws.readProviders();
    } catch (e) {
      error = errorText(e);
    }
  }
  async function refresh(added?: string) {
    editor = undefined;
    if (added && ws.runtimes.android) {
      ws.addedProvider = added;
      await navigate(section);
      if (!error) ws.notify('Провайдер добавлен');
      return;
    }
    if (ws.cwd) await ws.reload();
    await navigate(section);
    if (!error && !ws.error) ws.notify('Настройки Pi обновлены');
  }
  async function remove(provider: Provider) {
    if (
      !(await confirm(
        `${ws.profileName}: удалить «${provider.name}», его модели и ключ? История останется на диске.`,
        { title: 'Удалить подключение', kind: 'warning' },
      ))
    )
      return;
    try {
      await invoke('delete_provider', { profile: ws.profile, id: provider.id });
      await refresh();
    } catch (e) {
      error = errorText(e);
    }
  }
</script>

<Modal label="Настройки Axiom2" large close={hide}>
  <div class="layout">
    <aside use:selection={section}>
      <h3>Настройки</h3>
      {#each sections as item}
        <button class:chosen={item.id === section} disabled={editing} onclick={() => navigate(item.id)}>
          <item.icon size={16} />
          {item.title}
        </button>
      {/each}
      <small>Axiom2 · {displayVersion(version)}</small>
    </aside>
    <button class="icon cross" disabled={editing} aria-label="Закрыть настройки" onclick={() => close()}>
      <X size={17} />
    </button>
    {#if editor}
      <ProviderEditor original={editor} back={() => (editor = undefined)} changed={refresh} />
    {:else}
      <div
        class="body"
        use:pageTurn={2 * sections.findIndex((s) => s.id === section) +
          Number(section === 'extensions' && mcp)}
      >
        <h2>{sections.find((s) => s.id === section)?.title}</h2>
        {#if error}<p class="problem" role="alert">{error}</p>{/if}
        {#if ws.busy && !editing && !ws.packageTask}
          <p class="hint">{section === 'providers' && ws.runtimes.android
            ? 'Можно добавить провайдера. Занятые чаты обновят модели после ответа Pi.'
            : 'Изменения профиля будут доступны, когда Pi закончит работу.'}</p>
        {/if}
        {#if section === 'providers'}
          <p>
            {ws.profileName} · {ws.profile === 'axiom'
              ? 'Подключения и ключи сохраняются только в Axiom2.'
              : 'Изменения затронут и терминальный Pi.'}
          </p>
          <button
            class="primary"
            disabled={!canAdd}
            onclick={() =>
              (editor = { name: '', baseUrl: '', api: 'openai-completions', models: [], hasKey: false })}
          >
            <Plus size={16} /> Добавить провайдера
          </button>
          <ProxySettings />
          {#each ws.providers as p (p.id)}
            <div class="card">
              <div class="line">
                <div class="badge"><Server size={18} /></div>
                <div class="grow">
                  <h3 class="ellipsis">{p.name}</h3>
                  <small class="ellipsis">{p.baseUrl}</small>
                </div>
                <button
                  class="icon"
                  title="Изменить"
                  aria-label="Изменить"
                  disabled={ws.busy}
                  onclick={() => (editor = p)}
                >
                  <Pencil size={15} />
                </button>
                <button
                  class="icon"
                  title="Дублировать без ключа"
                  aria-label="Дублировать без ключа"
                  disabled={ws.busy}
                  onclick={() => (editor = { ...p, id: undefined, hasKey: false, name: p.name + ' · копия' })}
                >
                  <Copy size={15} />
                </button>
                <button
                  class="icon danger"
                  title="Удалить"
                  aria-label="Удалить"
                  disabled={ws.busy}
                  onclick={() => remove(p)}
                >
                  <Trash2 size={15} />
                </button>
              </div>
              <div class="caption">
                <span>{apis[p.api]}</span><span>Моделей: {p.models.length}</span>
                <span>{p.hasKey ? 'Ключ сохранён' : 'Без ключа'}</span>
              </div>
            </div>
          {:else}
            <div class="empty">
              <PlugZap size={24} />
              <h3>Свой сервер или локальная модель</h3>
              <p>
                Укажите адрес API и загрузите список моделей. Если сервер не отдаёт список, добавьте ID
                вручную.
              </p>
            </div>
          {/each}
          {#if live.length}
            <h4>Другие подключения Pi</h4>
            {#each live as id}<div class="line rule">
                <Box size={16} /><span class="grow ellipsis">{ws.providerName(id)}</span><small>
                  Моделей: {ws.models.filter((m) => m.provider === id).length}
                </small>
              </div>{/each}
            <p class="hint">Эти подключения настраиваются самим Pi или его расширениями.</p>
          {/if}
        {:else if section === 'extensions'}
          {#if ws.runtimes.android}
            {#if import.meta.env.VITE_NETWORK_ONLY === '1'}
              <p>Управляйте расширениями на устройстве, где запущен Pi.</p>
            {:else if ws.local}
              <PackageSettings {close} />
            {:else}
              <div class="empty">
                <Puzzle size={24} />
                <h3>Расширения на телефоне</h3>
                <p>Пакеты и скиллы устанавливаются в Alpine для всех локальных проектов. Откройте Linux, чтобы увидеть список или установить пакет.</p>
                <button class="primary" onclick={manageLinux}>Локальный Pi</button>
              </div>
            {/if}
          {:else}
          <div class="tabs" role="group" aria-label="Раздел расширений" use:selection={mcp}>
            <button disabled={editing} aria-pressed={!mcp} onclick={() => (mcp = false)}>
              Пакеты и скиллы
            </button>
            <button disabled={editing} aria-pressed={mcp} onclick={() => (mcp = true)}>MCP-серверы</button>
          </div>
          {#if mcp}<McpSettings />{:else}<PackageSettings {close} />{/if}
          {/if}
        {:else}
          {#if !ws.runtimes.android}<AppUpdate />
            <EngineSettings />{:else if import.meta.env.VITE_NETWORK_ONLY !== '1'}<button
              class="link"
              onclick={manageLinux}
            >
              Локальный Pi · управление образом
            </button>{/if}
          <h4>Оформление</h4>
          <div class="line">
            <span class="grow">Тема окна</span><button class="secondary" onclick={toggleTheme}>
              {#if light}<Sun size={16} /> Светлая{:else}<Moon size={16} /> Тёмная{/if}
            </button>
          </div>
          <FontSettings />
          <p class="hint">
            Pi имеет права вашей учётной записи, может выполнять команды и изменять файлы. Открывайте только
            доверенные проекты.
          </p>
        {/if}
      </div>
    {/if}
  </div>
</Modal>

<style>
  .tabs {
    display: flex;
    width: fit-content;
    background: var(--input);
    border: 1px solid var(--line);
    padding: 3px;
    gap: 3px;
    border-radius: var(--radius-panel);
    margin-bottom: 17px;
  }
  .tabs button,
  .body > .primary {
    white-space: nowrap;
  }
  .tabs button {
    color: var(--sub);
    padding: 7px 14px;
  }
  .tabs button:hover {
    color: var(--fg);
  }
  .tabs button[aria-pressed='true'] {
    color: var(--accent);
  }
  .layout {
    display: flex;
    height: min(650px, 88vh);
    min-height: 0;
    position: relative;
  }
  aside {
    width: 195px;
    flex-shrink: 0;
    color: var(--rail-ink);
    background: var(--plate);
    border-right: 1px solid var(--rail-edge);
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 27px 12px 18px;
  }
  aside h3 {
    font: 580 14px/1.4 var(--display);
    letter-spacing: -0.04em;
    margin: 0 12px 15px;
  }
  aside small {
    margin: auto 12px 0;
    color: var(--rail-muted);
  }
  aside button {
    padding: 10px 12px;
    justify-content: flex-start;
    color: var(--rail-sub);
    font-weight: 500;
    gap: 10px;
  }
  aside button:hover {
    background: var(--rail-hover);
  }
  aside button:focus-visible {
    outline: 2px solid var(--rail-accent);
    outline-offset: -2px;
  }
  aside .chosen,
  aside .chosen:hover {
    color: var(--rail-on-control);
    background: var(--rail-control);
    font-weight: 580;
  }
  aside .chosen:focus-visible {
    outline-offset: 2px;
  }
  aside .chosen :global(svg) {
    color: var(--rail-on-control);
  }
  .cross {
    position: absolute;
    top: 17px;
    right: 17px;
    z-index: 2;
  }
  .body {
    flex: 1;
    min-width: 0;
    overflow: auto;
    padding: 26px 30px 28px;
  }
  .body h2 {
    margin-bottom: 20px;
  }
  .body p {
    margin: 14px 0 18px;
  }
  .body h4 {
    margin: 28px 0 12px;
  }
  .body > .primary {
    margin-bottom: 6px;
  }
  .card {
    padding: 16px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    margin-top: 12px;
    background: var(--raised);
  }
  .badge {
    display: grid;
    place-items: center;
    min-width: 36px;
    height: 36px;
    color: var(--sub);
  }
  .line {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
  }
  .rule {
    padding: 8px 0;
    min-height: 42px;
    border-bottom: 1px solid var(--line);
  }
  .caption {
    margin-top: 14px;
    color: var(--sub);
    display: flex;
    gap: 8px;
    font-size: 12px;
  }
  .caption span + span {
    border-inline-start: 1px solid var(--edge);
    padding-inline-start: 8px;
  }
  .card small {
    display: block;
    margin-top: 3px;
  }
  .empty {
    color: var(--muted);
    text-align: center;
    margin-top: 16px;
    border: 1px dashed var(--edge);
    padding: 28px 20px 20px;
    border-radius: var(--radius-panel);
  }
  .empty h3 {
    margin-top: 10px;
    color: var(--fg);
  }
  .empty p {
    max-width: 380px;
    margin: 6px auto 10px;
  }
  .hint {
    font-size: 12px;
  }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    .layout {
      flex-direction: column;
      height: var(--screen);
    }
    .layout aside {
      flex-direction: row;
      width: 100%;
      padding: 5px 48px 5px 6px;
      gap: 4px;
      border: none;
      border-bottom: 1px solid var(--rail-edge);
    }
    aside h3,
    aside small,
    .body h2,
    .layout aside .chosen::before,
    .card .badge {
      display: none;
    }
    .layout aside button {
      flex: 1 1 auto;
      justify-content: center;
      min-height: 38px;
      padding: 0 6px;
      font-size: 13px;
      gap: 6px;
    }
    .layout aside button {
      min-width: 0;
      padding-inline: 3px;
      font-size: clamp(12px, 3.55vw, 14px);
    }
    .empty .primary { margin-top: 16px; }
    aside:has(button:nth-of-type(3)) button :global(svg) {
      display: none;
    }
    .cross {
      width: 40px;
      height: 40px;
      right: 3px;
      top: 4px;
    }
    .body {
      min-height: 0;
      padding: 12px;
    }
    .body p {
      margin: 6px 0 12px;
    }
    .body h4 {
      margin: 16px 0 8px;
    }
    .card,
    .empty {
      padding: 10px;
    }
    .line {
      gap: 4px;
    }
    .caption {
      margin-top: 8px;
      flex-wrap: wrap;
    }
  }
</style>
