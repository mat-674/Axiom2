<script lang="ts">
  import { ChevronLeft, FileJson, Globe, Terminal, LoaderCircle } from '@lucide/svelte';
  import {
    modes,
    localServer,
    jsonServers,
    type Change,
    type Exposure,
    type ServerConfig,
  } from '../lib/mcp.ts';
  import { errorText } from '../lib/types.ts';
  import { ws } from '../lib/workspace.svelte.ts';

  let {
    back,
    save,
    pending,
  }: { back: () => void; save: (value: Change) => Promise<void>; pending: boolean } = $props();
  const methods = [
    { id: 'local', title: 'Команда', icon: Terminal },
    { id: 'http', title: 'HTTP', icon: Globe },
    { id: 'json', title: 'JSON', icon: FileJson },
  ] as const;
  let method = $state<'local' | 'http' | 'json'>('local');
  let name = $state('');
  let line = $state('');
  let url = $state('');
  let token = $state('');
  let json = $state('');
  let picked = $state('');
  let mode = $state<Exposure>('codemode');
  let error = $state('');
  const parsed = $derived.by(() => {
    if (method === 'json' && json.trim()) {
      try {
        return { entries: jsonServers(json), issue: '' };
      } catch (e) {
        return { entries: [], issue: errorText(e) };
      }
    }
    return { entries: [], issue: '' };
  });
  const selected = $derived(
    parsed.entries.length === 1 ? parsed.entries[0] : parsed.entries.find((s) => s.name === picked),
  );
  const example =
    '{"mcpServers":{"codegraph":{"command":"codegraph","args":["serve","--mcp"],"exposure":"direct"}}}';

  async function submit() {
    if (pending || ws.busy) return;
    error = '';
    try {
      let config: ServerConfig;
      if (method === 'json') {
        if (!selected) throw Error(parsed.issue || 'Выберите один сервер из JSON.');
        config = selected.config;
      } else if (method === 'http') {
        const key = token.trim();
        if (key && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
          throw Error('Укажите имя переменной окружения, а не сам токен.');
        config = { url: url.trim(), exposure: mode };
        if (key) config.headers = { Authorization: 'Bearer ${' + key + '}' };
      } else {
        config = { ...localServer(line), exposure: mode };
      }
      await save({ action: 'add', name: selected?.name || name.trim(), config });
    } catch (e) {
      error = errorText(e);
    }
  }
</script>

<form
  onsubmit={(e) => {
    e.preventDefault();
    void submit();
  }}
>
  <div class="row">
    <button type="button" class="icon" aria-label="Назад к MCP" disabled={pending} onclick={back}>
      <ChevronLeft size={17} />
    </button>
    <h3>Новый сервер · {ws.profileName}</h3>
  </div>
  <fieldset disabled={ws.busy || pending}>
    <div class="row methods">
      {#each methods as item}
        <button
          type="button"
          class:active={method === item.id}
          aria-pressed={method === item.id}
          onclick={() => {
            method = item.id;
            error = '';
          }}
        >
          <item.icon size={14} />{item.title}
        </button>
      {/each}
    </div>
    {#if method === 'json'}
      <label>
        Конфигурация MCP<textarea
          spellcheck="false"
          placeholder={example}
          rows="5"
          bind:value={json}
          oninput={() => {
            picked = '';
            error = '';
          }}></textarea>
      </label>
      {#if parsed.entries.length > 1}
        <label>
          Сервер из JSON<select bind:value={picked}>
            <option value="">Выберите один сервер</option>{#each parsed.entries as entry}<option
                value={entry.name}
              >
                {entry.name}
              </option>{/each}
          </select>
        </label>
      {:else if selected?.name}
        <p>
          Будет добавлен сервер <strong>{selected.name}</strong>{selected.config.enabled === false
            ? ' (выключен)'
            : ''}.
        </p>
      {:else if selected}
        <label>Имя сервера<input required bind:value={name} placeholder="my-tools" /></label>
      {/if}
    {:else}
      <div class="row fields">
        <label>
          Имя сервера<input required bind:value={name} placeholder="my-tools" spellcheck="false" />
        </label>
        <label>
          Доступ модели<select bind:value={mode}>
            {#each Object.entries(modes) as [value, title]}<option {value}>{title}</option>{/each}
          </select>
        </label>
      </div>
      {#if method === 'local'}
        <label>
          Команда запуска<input
            bind:value={line}
            required
            spellcheck="false"
            placeholder="npx -y @playwright/mcp@latest"
          />
        </label>
        <p>
          Путь с пробелами заключите в кавычки. Для переменных окружения и рабочей папки используйте JSON.
        </p>
      {:else}
        <label>
          Адрес MCP<input type="url" bind:value={url} required placeholder="https://example.com/mcp" />
        </label>
        <label>
          Переменная окружения для Bearer-токена · необязательно<input
            bind:value={token}
            placeholder="MCP_TOKEN"
            spellcheck="false"
            autocomplete="off"
          />
        </label>
      {/if}
    {/if}
    <p>
      Подключайте только доверенные серверы. Pi запускает локальные программы с вашими правами. Параметры
      сохраняются в mcp.json без шифрования.
    </p>
    {#if error}<div class="problem" role="alert">{error}</div>{/if}
    <div class="actions">
      <button class="ghost" type="button" onclick={back}>Отмена</button>
      <button class="primary">
        {#if pending}<LoaderCircle class="spin" size={14} />{/if}Добавить сервер
      </button>
    </div>
  </fieldset>
</form>

<style>
  fieldset {
    border: 0;
    min-width: 0;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 12px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .methods {
    margin-top: 12px;
    flex-wrap: wrap;
  }
  .methods button {
    border: 1px solid var(--edge);
    background: var(--input);
    padding: 7px 12px;
    color: var(--sub);
  }
  .methods button.active {
    color: var(--accent);
    border-color: var(--accent);
    background: var(--tint);
  }
  label {
    display: grid;
    gap: 5px;
    color: var(--sub);
    min-width: 0;
  }
  .fields label {
    flex: 1;
  }
  input,
  select,
  textarea {
    color: var(--fg);
  }
  textarea {
    font-family: var(--mono);
    resize: vertical;
    min-height: 75px;
    max-height: 200px;
  }
  p {
    font-size: calc(1rem - 1px);
    overflow-wrap: anywhere;
  }
</style>
