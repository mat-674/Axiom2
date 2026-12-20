<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import {
    Check,
    ChevronLeft,
    Download,
    FolderSearch,
    Globe,
    LoaderCircle,
    Network,
    PlugZap,
    Plus,
    Power,
    RefreshCw,
    Terminal,
    Trash2,
  } from '@lucide/svelte';
  import { basename, errorText } from '../lib/types.ts';
  import { ws } from '../lib/workspace.svelte.ts';
  import {
    modes,
    type Change,
    type McpServer,
    type ProfileServers,
    type Report,
    type Reports,
    type ServerList,
  } from '../lib/mcp.ts';
  import McpAdd from './McpAdd.svelte';

  const titles: Record<string, string> = {
    codegraph: 'CodeGraph',
    playwright: 'Playwright',
    context7: 'Context7',
  };
  let data = $state.raw<ProfileServers>();
  let terminal = $state.raw<ServerList>();
  let report = $state.raw<Reports>();
  let adding = $state(false);
  let removing = $state('');
  let progress = $state('');
  let error = $state('');
  let message = $state('');
  const busy = $derived(!!progress || ws.busy);
  const active = $derived(data?.servers ?? []);
  const found = $derived(
    data?.detected.filter(
      (d) => !active.some((s) => s.name === d.name || (d.name === 'codegraph' && s.graph)),
    ) ?? [],
  );
  const graph = $derived(
    active.some((s) => s.graph && s.enabled) && data?.detected.some((d) => d.name === 'codegraph'),
  );
  const projectReports = $derived(report?.servers.filter((s) => s.project) ?? []);
  const read = () =>
    invoke<ProfileServers>('mcp_servers', {
      profile: ws.profile,
      expected: ws.cwd || null,
      importing: false,
    });
  onMount(() => {
    void load();
  });

  function back() {
    adding = false;
    removing = error = message = '';
    terminal = undefined;
  }
  async function load(importing = false) {
    back();
    progress = 'Читаем список…';
    try {
      if (importing)
        terminal = await invoke<ServerList>('mcp_servers', { profile: ws.profile, importing: true });
      else {
        report = undefined;
        data = await read();
      }
    } catch (e) {
      error = errorText(e);
    } finally {
      progress = '';
    }
  }
  async function change(change: Change) {
    if (busy || !data) return;
    error = message = '';
    progress = 'Сохраняем…';
    ws.changing = true;
    try {
      await invoke('change_mcp', { profile: ws.profile, revision: data.revision, change });
      back();
      report = undefined;
      data = await read();
      ws.changing = false;
      if (ws.cwd) {
        progress = 'Переподключаем Pi…';
        await ws.reload();
        if (ws.error) error = ws.error;
      }
      if (change.action === 'remove') message = 'Сервер удалён из профиля.';
      else if (['preset', 'add', 'import'].includes(change.action))
        message = 'Сервер добавлен. Нажмите «Проверить все», чтобы увидеть инструменты.';
      else message = 'Настройки сервера сохранены.';
    } catch (e) {
      error = errorText(e);
    } finally {
      ws.changing = false;
      progress = '';
    }
  }
  async function check() {
    if (busy) return;
    back();
    progress = 'Проверяем соединения…';
    report = undefined;
    try {
      data = await read();
      report = await invoke<Reports>('check_mcp', {
        runtime: ws.runtime,
        profile: ws.profile,
        expected: ws.cwd || null,
      });
      if (report.errors) error = `Ошибок в конфигурации MCP: ${report.errors}. Проверьте mcp.json.`;
      else if (!report.servers.length) message = 'Pi не нашёл настроенных серверов.';
    } catch (e) {
      error = errorText(e);
    } finally {
      progress = '';
    }
  }
  async function index() {
    if (busy || ws.indexing || !ws.ready) return;
    const { cwd, profile } = ws;
    ws.indexing = cwd;
    error = message = '';
    try {
      await invoke('index_project', { profile, expected: cwd });
      message = `Индекс готов · ${basename(cwd)}`;
      if (data) data = { ...data, indexed: true };
    } catch (e) {
      error = errorText(e);
    } finally {
      ws.indexing = '';
      if (ws.profile === profile) ws.notify(error || message);
    }
  }
</script>

{#snippet serverTitle(item: McpServer)}
  <div class="logo">
    {#if item.graph}<Network size={16} />{:else if item.local}<Terminal size={16} />{:else}<Globe
        size={16}
      />{/if}
  </div>
  <div class="grow">
    <h3 class="ellipsis" title={item.name}>
      {item.graph && item.name === 'codegraph' ? 'CodeGraph' : item.name}
    </h3>
    <small class="ellipsis" title={item.target}>{item.local ? 'stdio' : 'HTTP'} · {item.target}</small>
  </div>
{/snippet}

{#snippet result(item: Report)}
  <div class="diagnostic">
    {#if item.state === 'connected'}
      <span class="success"><Check size={14} />Соединение установлено</span> · Инструменты: {item.tools
        .length}{item.resources ? ' · Есть ресурсы' : ''}
      {#if item.tools.length}
        <div class="tools">
          {#each item.tools as tool}<code>{tool}</code>{/each}
        </div>
      {/if}
    {:else if item.state === 'disabled'}Выключен
    {:else}<span class="failed">
        {item.state === 'needs-auth' ? 'Требуется вход через Pi' : item.reason}
      </span>{/if}
  </div>
{/snippet}

{#if error}<div class="problem" role="alert">{error}</div>{/if}
{#if adding}
  <McpAdd {back} save={change} pending={!!progress} />
{:else if terminal}
  <div class="line">
    <button class="icon" aria-label="Назад к MCP" onclick={back} disabled={busy}>
      <ChevronLeft size={17} />
    </button>
    <h3>Импорт из терминального Pi</h3>
  </div>
  <p>
    В профиль Axiom2 скопируется только выбранная запись, включая её параметры и встроенные ключи. Ваши файлы
    авторизации и другие серверы останутся в терминале.
  </p>
  {#each terminal.servers as item}
    {@const exists = active.some((s) => s.name.replaceAll('-', '_') === item.name.replaceAll('-', '_'))}
    <div class="card line">
      {@render serverTitle(item)}
      <button
        class="secondary compact"
        disabled={busy || exists}
        onclick={() => change({ action: 'import', name: item.name, from: terminal!.revision })}
      >
        {exists ? 'Уже есть' : 'Импортировать'}
      </button>
    </div>
  {:else}<p>В профиле терминального Pi нет серверов MCP.</p>{/each}
{:else}
  <div class="line wrap">
    <button
      class="primary compact"
      disabled={busy || !data}
      onclick={() => {
        back();
        adding = true;
      }}
    >
      <Plus size={15} />Добавить сервер
    </button>
    {#if ws.profile === 'axiom'}
      <button class="secondary compact" disabled={busy || !data} onclick={() => load(true)}>
        <Download size={14} />Из Pi
      </button>
    {/if}
    <div class="grow"></div>
    <button
      class="link"
      title="Pi запустит все включённые серверы и запросит список инструментов"
      disabled={busy || (!active.length && !ws.cwd)}
      onclick={check}
    >
      <PlugZap size={14} />Проверить все
    </button>
    <button
      class="icon"
      title="Обновить список без запуска серверов"
      aria-label="Обновить список MCP"
      disabled={busy}
      onclick={() => load()}
    >
      <RefreshCw size={14} />
    </button>
  </div>
  <p>
    {ws.profileName} · {ws.profile === 'shared' ? 'Изменения затронут терминал. ' : ''}Проверка запускает все
    включённые серверы.
  </p>
  {#if progress}<div role="status" class="line note"><LoaderCircle size={14} class="spin" />{progress}</div>
  {:else if message && !error}<div role="status" class="success note"><Check size={14} />{message}</div>{/if}
  {#if found.length}
    <h4>Найдены на компьютере</h4>
    {#each found as program}
      <div class="card line">
        <div class="logo"><Network size={16} /></div>
        <div class="grow">
          <h3>{titles[program.name]}</h3>
          <small class="ellipsis" title={program.path}>{program.path}</small>
        </div>
        <button
          class="secondary compact"
          disabled={busy}
          onclick={() => change({ action: 'preset', name: program.name })}
        >
          Подключить
        </button>
      </div>
    {/each}
  {/if}
  {#if graph}
    <div class="project line wrap">
      <FolderSearch size={16} />
      <div class="grow" title={ws.cwd}>
        <strong class="ellipsis">{ws.cwd ? basename(ws.cwd) : 'Индекс CodeGraph'}</strong>
        <small>
          {!ws.ready
            ? 'Откройте проект для индексации.'
            : data?.indexed
              ? 'Локальный индекс · .codegraph'
              : 'Будет создан локальный индекс .codegraph'}
        </small>
      </div>
      {#if ws.ready}
        <button class="secondary compact" disabled={busy || !!ws.indexing} onclick={index}>
          {#if ws.indexing === ws.cwd}<LoaderCircle class="spin" size={14} />Индексация…{:else}{data?.indexed
              ? 'Обновить индекс'
              : 'Индексировать проект'}{/if}
        </button>
      {/if}
    </div>
  {/if}
  {#if active.length}
    <h4>Серверы профиля · {active.length}</h4>
    {#each active as item (item.name)}
      {@const status = report?.servers.find((s) => s.name === item.name)}
      <div class="card">
        <div class="line wrap">
          {@render serverTitle(item)}
          <select
            aria-label={'Доступ модели: ' + item.name}
            title="Как модель получает инструменты"
            value={item.exposure}
            disabled={busy}
            onchange={(e) => change({ action: 'exposure', name: item.name, mode: e.currentTarget.value })}
          >
            {#each Object.entries(modes) as [value, title]}<option {value}>{title}</option>{/each}
          </select>
          <button
            class="icon"
            class:on={item.enabled}
            title={item.enabled ? 'Выключить' : 'Включить'}
            aria-label={(item.enabled ? 'Выключить ' : 'Включить ') + item.name}
            disabled={busy}
            onclick={() => change({ action: 'enable', name: item.name, enabled: !item.enabled })}
          >
            <Power size={15} />
          </button>
          <button
            class="icon danger"
            title="Удалить из профиля"
            aria-label={'Удалить ' + item.name}
            disabled={busy}
            onclick={() => (removing = item.name)}
          >
            <Trash2 size={15} />
          </button>
        </div>
        {#if removing === item.name}
          <div class="actions wrap remove">
            <span class="grow">Удалить запись? Программа останется на компьютере.</span><button
              class="ghost compact"
              disabled={busy}
              onclick={() => (removing = '')}
            >
              Отмена
            </button><button
              class="secondary compact failed"
              disabled={busy}
              onclick={() => change({ action: 'remove', name: item.name })}
            >
              Удалить
            </button>
          </div>
        {:else if status?.project}<div class="diagnostic">
            Проект меняет эту настройку. Результат проверки — ниже.
          </div>
        {:else if status}{@render result(status)}
        {:else if !item.enabled}<div class="diagnostic">Выключен</div>{/if}
      </div>
    {/each}
  {:else if !progress && !found.length && !error}<p>
      Пока нет серверов. Добавьте команду запуска, адрес или JSON из инструкции.
    </p>{/if}
  {#if projectReports.length}
    <h4>Настройки проекта · только просмотр</h4>
    {#each projectReports as item}<div class="card">
        <h3>{item.name}</h3>
        {@render result(item)}
      </div>{/each}
  {/if}
  <p>Подключайте только доверенные серверы: локальные программы работают с вашими правами.</p>
{/if}

<style>
  .line {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .wrap {
    flex-wrap: wrap;
  }
  p,
  .note,
  .diagnostic,
  .remove {
    font-size: calc(1rem - 1px);
    line-height: 1.55;
    overflow-wrap: anywhere;
  }
  p {
    margin-top: 11px;
  }
  h4 {
    margin: 20px 0 8px;
  }
  .problem {
    margin: 0 0 10px;
  }
  .card,
  .project {
    padding: 12px 14px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    margin-top: 8px;
    background: var(--raised);
  }
  .project {
    background: var(--tint);
    margin-top: 15px;
  }
  .logo {
    display: grid;
    place-items: center;
    flex-shrink: 0;
    width: 31px;
    height: 31px;
    color: var(--sub);
  }
  .ellipsis,
  small {
    display: block;
  }
  small {
    margin-top: 3px;
  }
  .card .grow,
  .project .grow {
    min-width: 105px;
  }
  .card select {
    width: auto;
    font-size: calc(1rem - 1px);
    padding: 5px 7px;
    background: var(--panel);
  }
  .note,
  .diagnostic,
  .remove {
    color: var(--sub);
    margin-top: 9px;
  }
  .success {
    display: inline-flex;
    align-items: center;
    vertical-align: middle;
    gap: 5px;
  }
  .success,
  .on {
    color: var(--green);
  }
  .failed {
    color: var(--danger);
  }
  .tools {
    display: flex;
    flex-wrap: wrap;
    max-height: 125px;
    overflow: auto;
    gap: 5px;
    margin-top: 7px;
  }
  code {
    background: var(--tint);
    color: var(--accent);
    padding: 3px 6px;
    font-size: calc(1rem - 2px);
    border-radius: 6px;
    max-width: 100%;
    user-select: text;
  }
</style>
