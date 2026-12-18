<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Check, Download, GitBranch, LoaderCircle, Puzzle, RefreshCw, Trash2 } from '@lucide/svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { errorText } from '../lib/types.ts';
  import { ws } from '../lib/workspace.svelte.ts';

  type Package = { source: string; normalized: string | null };
  type Action = 'install' | 'update' | 'remove';
  let { close }: { close: () => void } = $props();
  let packages = $state.raw<Package[]>([]);
  let spec = $state('');
  let preview = $state('');
  let problem = $state('');
  let activity = $state('');
  let result = $state('');
  let loading = $state(true);
  const busy = $derived(loading || ws.busy || !!activity);
  // GitHub owner/repo is case-insensitive, unlike a branch or tag.
  const identity = (source: string) => source.replace(/^git:[^@]+/, (repo) => repo.toLowerCase());
  const installed = $derived(
    !!preview && packages.some((p) => p.normalized && identity(p.normalized) === identity(preview)),
  );
  const canInstall = $derived(!!preview && !busy && !installed);

  async function load() {
    packages = await invoke<Package[]>('packages', { profile: ws.profile });
  }
  onMount(() => {
    load()
      .catch((e) => (problem = errorText(e)))
      .finally(() => (loading = false));
  });

  async function parse(input: string) {
    spec = input;
    preview = problem = result = '';
    if (!input.trim()) return;
    try {
      const source = await invoke<string>('parse_package', { input });
      if (spec === input) preview = source;
    } catch (e) {
      if (spec === input) problem = errorText(e);
    }
  }

  async function change(action: Action, source: string) {
    if (busy || (action === 'install' && !canInstall)) return;
    activity = { install: 'Установка', update: 'Обновление', remove: 'Удаление' }[action] + ' · ' + source;
    result = problem = '';
    ws.changing = true;
    try {
      await invoke('change_package', { runtime: ws.runtime, profile: ws.profile, action, source });
      if (action === 'install') spec = preview = '';
      await load();
      ws.changing = false;
      if (ws.cwd) {
        activity = 'Загрузка команд Pi…';
        await ws.connect(ws.cwd, true);
        if (ws.error) problem = ws.error;
      }
      result = { install: 'Пакет установлен', update: 'Пакет обновлён', remove: 'Пакет удалён' }[action];
    } catch (e) {
      problem = errorText(e);
    } finally {
      activity = '';
      ws.changing = false;
    }
  }

  async function insert(name: string) {
    const prefix = `/${name} `;
    if (!ws.draft.startsWith(prefix)) ws.draft = prefix + ws.draft;
    close();
    await tick();
    document.getElementById('prompt')?.focus();
  }
</script>

<p class="scope">
  {ws.profileName} · {ws.profile === 'axiom'
    ? 'Для всех проектов Axiom2'
    : 'Изменения затронут и терминальный Pi'}
</p>
<div class="line">
  <textarea
    aria-label="Источник пакета"
    placeholder="Ссылка на GitHub, имя npm или команда установки"
    spellcheck="false"
    rows="1"
    value={spec}
    disabled={!!activity}
    oninput={(event) => parse(event.currentTarget.value)}
    onkeydown={(event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        if (canInstall) void change('install', preview);
      }
    }}></textarea>
  <button class="primary" disabled={!canInstall} onclick={() => change('install', preview)}>
    <Download size={15} /> Установить
  </button>
</div>
<div class="feedback" aria-live="polite">
  {#if activity}
    <div class="line"><LoaderCircle size={15} class="spin" /> {activity}</div>
  {:else if problem}
    <div role="alert" class="problem">{problem}</div>
  {:else if result}
    <div class="line success"><Check size={15} /> {result}</div>
  {:else if preview}
    <div class="preview">
      {installed ? 'Уже установлен' : preview.startsWith('git:') ? 'Весь репозиторий' : 'Пакет npm'} ·
      <code>{preview}</code>
    </div>
  {:else}
    Например: <code>Nutlope/hallmark</code> или <code>pi install npm:@scope/name</code>
  {/if}
</div>
<p class="hint">Ставьте только проверенные пакеты: они могут выполнять код с вашими правами.</p>
<h4>Установленные · {packages.length}</h4>
{#each packages as pkg}
  {@const commands = ws.commands.filter(
    (c) =>
      c.sourceInfo?.scope === 'user' &&
      c.sourceInfo.origin === 'package' &&
      c.sourceInfo.source === pkg.source,
  )}
  <div class="package">
    <div class="line">
      {#if pkg.normalized?.startsWith('git:')}<GitBranch size={16} />{:else}<Puzzle size={16} />{/if}
      <span class="grow ellipsis" title={pkg.source}>{pkg.source}</span>
      {#if pkg.normalized}
        <button
          class="icon"
          aria-label="Обновить"
          title="Обновить"
          disabled={busy}
          onclick={() => change('update', pkg.source)}
        >
          <RefreshCw size={15} />
        </button>
        <button
          class="icon danger"
          aria-label="Удалить"
          title="Удалить"
          disabled={busy}
          onclick={() => change('remove', pkg.source)}
        >
          <Trash2 size={15} />
        </button>
      {/if}
    </div>
    {#if commands.length}
      <div class="commands">
        {#each commands as cmd}
          <button
            title={'Вставить в чат' + (cmd.description ? ' · ' + cmd.description : '')}
            disabled={busy || !ws.ready}
            onclick={() => insert(cmd.name)}
          >
            /{cmd.name}
          </button>
        {/each}
      </div>
    {/if}
  </div>
{:else}
  <p>{loading ? 'Загрузка…' : 'В этом профиле пока нет пакетов.'}</p>
{/each}
{#if packages.length}
  <p class="hint">
    {ws.ready
      ? 'Нажмите на команду, чтобы вставить её в чат. Все команды — по /.'
      : 'Откройте проект, чтобы увидеть доступные команды пакетов.'}
  </p>
{/if}

<style>
  .scope {
    margin-bottom: 14px;
  }
  .line,
  .commands {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
  }
  textarea {
    field-sizing: content;
    resize: none;
    line-height: 1.4;
    max-height: 6em;
  }
  .feedback,
  .hint {
    margin-top: 9px;
    font-size: calc(1rem - 1px);
    line-height: 1.6;
    color: var(--sub);
    overflow-wrap: anywhere;
  }
  code {
    font-size: 0.96em;
    user-select: text;
  }
  .preview code {
    color: var(--accent);
  }
  .success {
    color: var(--green);
  }
  h4 {
    margin: 28px 0 12px;
  }
  .package {
    padding: 8px 0;
    min-height: 42px;
    border-bottom: 1px solid var(--line);
  }
  .commands {
    margin: 6px 0 6px 25px;
    flex-wrap: wrap;
    gap: 5px;
  }
  .commands button {
    max-width: 100%;
    padding: 5px 8px;
    overflow-wrap: anywhere;
    color: var(--accent);
    background: var(--tint);
    font: 450 calc(1rem - 1.5px) var(--mono);
  }
  .commands button:hover {
    box-shadow: inset 0 0 0 1px var(--accent);
  }
</style>
