<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import {
    ChevronLeft,
    ChevronDown,
    Plus,
    Search,
    RefreshCw,
    SlidersHorizontal,
    Trash2,
    LoaderCircle,
  } from '@lucide/svelte';
  import { apis, errorText, thinkingLevels, type Provider } from '../lib/types.ts';
  import { levelEnabled, modelSource, newModel, setLevel } from '../lib/models.ts';
  import { ws } from '../lib/workspace.svelte.ts';

  let { original, back, changed }: { original: Provider; back: () => void; changed: (added?: string) => Promise<void> } =
    $props();
  const copy = () => structuredClone(original);
  let form = $state<Provider>(copy());
  let key = $state('');
  let clear = $state(false);
  let error = $state('');
  let fetching = $state(false);
  let found = $state.raw<string[]>([]);
  let query = $state('');
  let expanded = $state('');
  let limit = $state(60);
  const credentials = $derived({ key: key.trim() || null, clear });
  const selected = $derived(new Map(form.models.map((m) => [m.id, m])));
  const discovered = $derived(new Set(found));
  const ids = $derived([...new Set([...selected.keys(), ...found])]);
  const term = $derived(query.trim().toLowerCase());
  const filtered = $derived(term ? ids.filter((id) => id.toLowerCase().includes(term)) : ids);
  const visible = $derived(ws.runtimes.android ? filtered.slice(0, limit) : filtered);
  const blocked = $derived(fetching || (ws.runtimes.android && !form.id ? ws.changing : ws.busy));

  function selectAll() {
    const added = filtered.filter((id) => !selected.has(id)).map((id) => newModel(id, form.api));
    if (added.length) form.models = [...form.models, ...added];
  }

  function toggle(id: string, enabled: boolean) {
    if (!enabled) {
      form.models = form.models.filter((m) => m.id !== id);
      if (id === expanded) expanded = '';
      return;
    }
    if (!id || selected.has(id)) return;
    form.models.push(newModel(id, form.api));
  }
  function manual() {
    const id = query.trim();
    if (!id || selected.has(id)) return;
    form.models.unshift(newModel(id, form.api));
    query = '';
    limit = 60;
  }
  async function fetchModels() {
    fetching = true;
    error = '';
    try {
      found = await invoke<string[]>('discover', {
        profile: ws.profile,
        id: form.id ?? null,
        baseUrl: form.baseUrl,
        api: form.api,
        credential: credentials,
      });
      query = '';
      limit = 60;
      if (found.length === 1 && !form.models.length) toggle(found[0], true);
    } catch (e) {
      error = errorText(e);
    } finally {
      fetching = false;
    }
  }
  async function save() {
    if (blocked) return;
    error = '';
    ws.changing = true;
    try {
      const payload = $state.snapshot(form);
      if (!payload.name.trim()) payload.name = new URL(payload.baseUrl).host;
      const id = await invoke<string>('save_provider', { profile: ws.profile, provider: payload, credential: credentials });
      key = '';
      ws.changing = false;
      await changed(form.id ? undefined : id);
    } catch (e) {
      error = errorText(e);
    } finally {
      ws.changing = false;
    }
  }
</script>

<form
  class="editor"
  onsubmit={(e) => {
    e.preventDefault();
    save();
  }}
>
  <div class="form-head">
    <button class="icon" type="button" onclick={back} aria-label="Назад" disabled={ws.changing}>
      <ChevronLeft size={18} />
    </button>
    <h2>{form.id ? 'Изменить подключение' : 'Новое подключение'}</h2>
  </div>
  <div class="scroll">
    <fieldset disabled={blocked}>
      <div class="columns">
        <label>
          Название<input placeholder="По адресу сервера" bind:value={form.name} maxlength="100" />
        </label>
        <label>
          Протокол<select
            bind:value={form.api}
            onchange={(e) => {
              found = [];
              const api = e.currentTarget.value as Provider['api'];
              for (const m of form.models) m.compat = newModel(m.id, api).compat;
            }}
          >
            {#each Object.entries(apis) as [id, name]}<option value={id}>{name}</option>{/each}
          </select>
        </label>
      </div>
      <label>
        Base URL<input
          type="url"
          placeholder={form.api === 'google-generative-ai'
            ? 'https://example.com/v1beta'
            : 'https://example.com/v1'}
          bind:value={form.baseUrl}
          oninput={() => (found = [])}
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          required
        />
      </label>
      <div class="credential">
        <label>
          API-ключ<input
            type="password"
            autocomplete="new-password"
            placeholder={form.hasKey
              ? 'Сохранён · введите для замены'
              : 'Необязательно для локальных моделей'}
            bind:value={key}
            disabled={clear}
          />
        </label>
        {#if form.hasKey}<label class="inline">
            <input type="checkbox" bind:checked={clear} onchange={() => (key = '')} /> Без ключа
          </label>{/if}
      </div>
      <p class="hint">
        {ws.profileName}: ключ хранится в auth.json без шифрования. После сохранения его можно только заменить
        или удалить.
      </p>
      <div class="model-heading">
        <h3>Модели <small>{form.models.length} выбрано</small></h3>
        <button type="button" class="secondary compact" disabled={!form.baseUrl.trim()} onclick={fetchModels}>
          {#if fetching}<LoaderCircle class="spin" size={14} />{:else}<RefreshCw size={14} />{/if} Получить модели
        </button>
      </div>
      <div class="lookup">
        <Search size={16} />
        <input
          bind:value={query}
          oninput={() => (limit = 60)}
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          aria-label="ID модели"
          placeholder="Поиск или ID модели вручную"
          onkeydown={(e) => {
            if (e.key === 'Enter' && !e.isComposing) {
              e.preventDefault();
              manual();
            }
          }}
        />
        <button
          type="button"
          disabled={!query.trim() || selected.has(query.trim())}
          class="ghost compact"
          onclick={manual}
        >
          <Plus size={14} /> Добавить ID
        </button>
      </div>
      {#if found.length}
        <div class="list-actions">
          <small>Сервер вернул моделей: {found.length}</small>
          <button
            type="button"
            class="link"
            disabled={!filtered.length}
            onclick={selectAll}
          >
            Выбрать найденные
          </button>
        </div>
      {/if}
      <div class="model-list">
        {#each visible as id (id)}
          {@const m = selected.get(id)}
          {@const source = modelSource(id)}
          <div class="model-line">
            <label class="inline">
              <input
                type="checkbox"
                checked={!!m}
                onchange={(e) => toggle(id, e.currentTarget.checked)}
              /><span class="ellipsis">{id}</span>
            </label>
            {#if source}<small title="Есть в каталоге Pi">{source}</small>{/if}
            {#if m}
              <button
                type="button"
                class="ghost compact"
                aria-label="Параметры модели"
                onclick={() => (expanded = expanded === id ? '' : id)}
              >
                <small>{m.contextWindow?.toLocaleString('ru')}</small>
                <SlidersHorizontal size={14} /><ChevronDown size={12} />
              </button>
              {#if !discovered.has(id)}<button
                  type="button"
                  class="icon"
                  aria-label="Убрать модель"
                  onclick={() => toggle(id, false)}
                >
                  <Trash2 size={14} />
                </button>{/if}
            {/if}
          </div>
          {#if m && expanded === id}
            <div class="detail columns">
              {#if source}
                <div class="wide list-actions">
                  <small>Каталог Pi · {source}</small>
                  <button
                    type="button"
                    class="link"
                    onclick={() => (form.models[form.models.indexOf(m)] = newModel(id, form.api))}
                  >
                    Взять параметры из каталога
                  </button>
                </div>
              {/if}
              <label>Контекст<input type="number" min="1" required bind:value={m.contextWindow} /></label>
              <label>
                Лимит ответа<input
                  type="number"
                  min="1"
                  max={m.contextWindow}
                  required
                  bind:value={m.maxTokens}
                />
              </label>
              <label class="inline"><input type="checkbox" bind:checked={m.reasoning} /> Reasoning</label>
              <label class="inline">
                <input
                  type="checkbox"
                  checked={m.input.includes('image')}
                  onchange={(e) => (m.input = e.currentTarget.checked ? ['text', 'image'] : ['text'])}
                /> Изображения
              </label>
              {#if m.reasoning}
                <p class="wide hint">
                  Отметьте уровни Pi и укажите значения для API. Пустое поле — стандартное значение Pi.
                </p>
                {#each thinkingLevels as level}
                  {@const enabled = levelEnabled(m, level)}
                  <div class="effort">
                    <label class="inline">
                      <input
                        type="checkbox"
                        checked={enabled}
                        onchange={(e) => setLevel(m, level, e.currentTarget.checked ? '' : null)}
                      />
                      {level}
                    </label>
                    <input
                      aria-label={`Значение API для ${level}`}
                      disabled={!enabled}
                      maxlength="64"
                      placeholder={enabled ? level : 'Скрыт'}
                      spellcheck="false"
                      value={m.thinkingLevelMap?.[level] ?? ''}
                      onchange={(e) => {
                        setLevel(m, level, e.currentTarget.value.trim());
                        e.currentTarget.value = m.thinkingLevelMap?.[level] ?? '';
                      }}
                    />
                  </div>
                {/each}
              {/if}
            </div>
          {/if}
        {/each}
        {#if visible.length < filtered.length}
          <button type="button" class="link more" onclick={() => (limit += 60)}>
            Ещё модели · осталось {filtered.length - visible.length}
          </button>
        {/if}
      </div>
    </fieldset>
  </div>
  <footer>
    {#if error}<p class="problem" role="alert">{error}</p>{/if}
    <div class="actions">
      <button type="button" class="secondary" onclick={back} disabled={ws.changing}>Отмена</button><button
        class="primary"
        disabled={blocked || !form.models.length}
      >
        Сохранить
      </button>
    </div>
  </footer>
</form>

<style>
  .editor {
    animation: lift var(--dur-short) var(--ease-out);
    display: flex;
    flex-direction: column;
    min-height: 0;
    flex: 1;
  }
  .form-head,
  .model-heading,
  .lookup,
  .model-line,
  .list-actions,
  .credential {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .form-head {
    padding: 22px 26px 15px 19px;
  }
  .scroll {
    overflow-y: auto;
    flex: 1;
    padding: 3px 27px 22px;
  }
  fieldset {
    margin: 0;
    padding: 0;
    border: none;
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }
  .columns {
    display: grid;
    grid-template-columns: 1fr 1.15fr;
    gap: 14px;
  }
  label:not(.inline) {
    display: grid;
    gap: 6px;
    min-width: 0;
    font-size: 12px;
    font-weight: 550;
  }
  .inline {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
    cursor: pointer;
  }
  .credential {
    align-items: flex-end;
  }
  .credential label:first-child,
  .model-line label {
    flex: 1;
  }
  .credential .inline {
    height: 36px;
  }
  .hint {
    font-size: 11.5px;
    line-height: 1.55;
    margin-top: -8px;
  }
  .model-heading,
  .list-actions {
    justify-content: space-between;
  }
  .model-heading {
    margin-top: 5px;
  }
  .model-heading small {
    margin-left: 5px;
    font-weight: 400;
  }
  .lookup {
    border: 1px solid var(--field-edge);
    border-radius: 9px;
    padding: 0 6px 0 11px;
    background: var(--input);
    color: var(--sub);
    gap: 4px;
  }
  .lookup:focus-within {
    outline: 2px solid var(--color-focus);
    outline-offset: -1px;
  }
  .lookup input {
    background: none;
    border: none;
    box-shadow: none;
    padding: 0 5px;
    flex: 1;
    outline-color: transparent;
  }
  .lookup button {
    white-space: nowrap;
  }
  .model-line {
    border-bottom: 1px solid var(--line);
    min-height: 39px;
  }
  .model-list {
    margin-top: -6px;
  }
  .wide {
    grid-column: 1 / -1;
  }
  .effort {
    display: grid;
    grid-template-columns: 80px 1fr;
    align-items: center;
    font-size: 12px;
  }
  .effort input:not([type='checkbox']) {
    padding: 6px 8px;
    font-size: 12px;
  }
  .detail {
    background: var(--input);
    padding: 14px;
    border-radius: 10px;
  }
  footer {
    border-top: 1px solid var(--line);
    padding: 14px 26px;
  }
  .problem {
    margin-bottom: 10px;
  }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    .form-head {
      padding: 5px 10px;
    }
    .form-head h2 {
      font-size: 15px;
    }
    .scroll {
      padding: 5px 12px 12px;
      scroll-padding-block: 10px;
    }
    .columns {
      grid-template-columns: minmax(0, 1fr);
    }
    .model-heading,
    .list-actions {
      flex-wrap: wrap;
      gap: 5px;
    }
    .list-actions .link, .more {
      min-height: 44px;
      white-space: normal;
    }
    .model-line { min-height: 46px; gap: 6px; }
    .model-line small { max-width: 25%; overflow: hidden; text-overflow: ellipsis; }
    .model-line button small { display: none; }
    .lookup input { min-width: 0; }
    footer {
      padding: 6px 12px;
    }
    .problem {
      max-height: calc(var(--screen) * 0.18);
      overflow: auto;
    }
  }
</style>
