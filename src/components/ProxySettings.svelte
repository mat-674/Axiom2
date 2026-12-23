<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { confirm } from '@tauri-apps/plugin-dialog';
  import { ChevronDown, ExternalLink, RefreshCw, Power, LoaderCircle, Plus, Check } from '@lucide/svelte';
  import { ws } from '../lib/workspace.svelte.ts';
  import { proxy } from '../lib/proxy.svelte.ts';
  const providers = [
    ['codex', 'Codex'], ['claude', 'Claude'], ['antigravity', 'Antigravity'],
    ['copilot', 'GitHub Copilot'], ['kimi', 'Kimi'], ['xai', 'xAI'],
  ];
  const status = $derived(proxy.status);
  const running = $derived(!!status?.running);
  const pending = $derived(!!proxy.pending);
  const login = $derived(proxy.login);
  const inUse = $derived(ws.projects.some((p) => p.chats.some((c) => c.busy && c.model?.provider === 'axiom-cliproxy')));
  let expanded = $state(!!proxy.login || !!proxy.pending || !!proxy.error);
  let adding = $state(false);
  let provider = $state('codex');
  let name = $state('');
  let url = $state('');
  let key = $state('');
  let models = $state('');
  let visibleModels = $state(false);
  const ids = $derived([...new Set(models.split(/[,\n]/).map((s) => s.trim()).filter(Boolean))]);
  const canSave = $derived(!pending && url.trim() && ids.length && (running ? name.trim() && key.trim() : key.trim() || url === status?.url));
  onMount(() => proxy.init());
  $effect(() => {
    if (proxy.error || login) expanded = true;
  });
  function toggleForm() {
    adding = !adding;
    key = name = '';
    url = running ? '' : status?.url ?? '';
    models = running ? '' : status?.models?.join(', ') ?? '';
  }
  async function save() {
    if (!canSave) return;
    if (await proxy.save(name.trim(), url.trim(), key, ids)) {
      key = name = url = models = '';
      adding = false;
    }
  }
  async function reset() {
    if (await confirm('Удалить все локальные авторизации CLIProxyAPI и ключи API? Настройки других провайдеров не изменятся.',
      { title: 'Сбросить CLIProxyAPI', kind: 'warning' }) && await proxy.refresh('reset')) {
      adding = false;
      key = name = url = models = '';
    }
  }
</script>

<section class="card proxy">
  <button class="line header" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
    {#if pending}<LoaderCircle size={16} class="spin" />{:else}<Power size={16} class={running ? 'online' : ''} />{/if}
    <strong>CLIProxyAPI</strong><small class="grow" aria-live="polite">
      {proxy.pending || (login ? 'Ждём входа' : proxy.error ? 'Проверьте модуль' : running ? `Запущен · ${status?.available?.length ?? 0} мод.` : 'Выключен')}
    </small>
    <ChevronDown size={16} class={expanded ? 'flip' : ''} />
  </button>
  {#if expanded}
    {#if proxy.error}<p class="problem" role="alert">{proxy.error}</p>{/if}
    {#if proxy.note}<p class="feedback" role="status"><Check size={15} />{proxy.note}</p>{/if}
    {#if running}
      <div class="line wrap">
        <button class="secondary compact" disabled={pending || !!login} onclick={() => proxy.refresh('status')}>
          <RefreshCw size={15} /> Обновить модели
        </button>
        <button class="ghost compact" disabled={pending || !!login || inUse} onclick={() => proxy.refresh('stop')}>Остановить</button>
      </div>
      {#if inUse}<small>Перед остановкой дождитесь ответа модели CLIProxyAPI.</small>{/if}
      {#if status?.available?.length}
        <details bind:open={visibleModels}>
          <summary>Доступные модели · {status.available.length}</summary>
          {#if visibleModels}<p class="models">{status.available.join(', ')}</p>{/if}
        </details>
      {:else if !proxy.error}<p>Войдите в аккаунт или добавьте API по ключу.</p>{/if}
      {#if login}
        <p>Завершите вход в браузере на этом устройстве.{#if login.code} Код: <code>{login.code}</code>{/if}</p>
        <div class="line wrap">
          <button class="link" onclick={() => invoke('open_web_link', { url: login?.url }).catch((e) => (proxy.error = String(e)))}>
            <ExternalLink size={14} /> Открыть браузер
          </button>
          <button class="secondary compact" disabled={pending} onclick={() => proxy.cancel()}>Отмена</button>
        </div>
      {:else}
        <div class="line account">
          <select aria-label="Аккаунт CLIProxyAPI" bind:value={provider} disabled={pending}>
            {#each providers as [id, label]}<option value={id}>{label}</option>{/each}
          </select>
          <button class="primary compact" disabled={pending} onclick={() => proxy.signIn(provider)}>
            <ExternalLink size={14} /> Войти
          </button>
        </div>
      {/if}
    {:else}
      <p>Локальный прокси для Pi. Ключи и входы хранятся на этом устройстве.</p>
      <div class="line wrap">
        <button class="primary compact" disabled={pending} onclick={() => { adding = false; key = ''; void proxy.refresh('start'); }}>
          Включить CLIProxyAPI
        </button>
        {#if status?.configured || proxy.error}
          <button class="link danger" disabled={pending} onclick={reset}>Сбросить данные</button>
        {/if}
      </div>
    {/if}
    {#if !login}
      <details open={adding}>
        <summary onclick={(e) => { e.preventDefault(); if (!pending) toggleForm(); }}>
          <Plus size={16} />{!running && status?.url ? 'Изменить подключение по ключу' : 'Добавить OpenAI-совместимый API'}
        </summary>
        {#if adding}
          <form onsubmit={(e) => { e.preventDefault(); void save(); }}>
            {#if running}<label>Название провайдера<input disabled={pending} placeholder="Мой API" maxlength="100" bind:value={name} /></label>{/if}
            <label>Адрес API<input disabled={pending} type="url" autocapitalize="off" spellcheck="false" placeholder="https://api.openai.com/v1" bind:value={url} /></label>
            <label>Ключ API<input disabled={pending} type="password" autocomplete="off" placeholder={!running && url && url === status?.url ? 'Сохранён · оставьте пустым для повтора' : 'Введите ключ'} bind:value={key} /></label>
            <label>ID моделей через запятую<input disabled={pending} autocapitalize="off" spellcheck="false" placeholder="gpt-4.1, gpt-4.1-mini" bind:value={models} /></label>
            <button type="submit" class="secondary compact" disabled={!canSave}>Сохранить подключение</button>
          </form>
        {/if}
      </details>
    {/if}
    {#if running}
      <button class="secondary panel" disabled={pending || !!login} onclick={() => proxy.openPanel()}>
        <ExternalLink size={16} /> Открыть панель управления
      </button>
      <small>В браузере доступны ключи и аккаунты. Не пересылайте ссылку. 127.0.0.1:{status?.port}</small>
      {#if ws.runtimes.android}<small>Служба Android поддерживает прокси до остановки модуля или закрытия Axiom2.</small>{/if}
    {/if}
  {/if}
</section>

<style>
  .proxy { margin: 14px 0; padding: clamp(10px, 2vw, 16px); border: 1px solid var(--line); border-radius: var(--radius-panel); background: var(--raised); overflow-wrap: anywhere; }
  .line, .feedback, summary { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .header { width: 100%; padding: 3px 0; background: transparent; text-align: left; }
  small { display: block; margin-top: 8px; color: var(--muted); line-height: 1.5; }
  .header small { margin: 0; text-align: right; color: var(--sub); white-space: normal; }
  .header :global(.online), .feedback { color: var(--green); }
  .header :global(.flip) { transform: rotate(180deg); }
  .wrap { flex-wrap: wrap; margin-top: 12px; }
  .panel { width: 100%; min-height: 44px; margin-top: 10px; white-space: normal; }
  .account { margin-top: 12px; }
  .account select { flex: 1; min-width: 0; min-height: 42px; }
  p { margin: 12px 0; font-size: .94rem; }
  details { margin-top: 8px; }
  summary { cursor: pointer; color: var(--accent); min-height: 37px; }
  .models { max-height: 10em; overflow-y: auto; user-select: text; }
  label { display: grid; gap: 5px; margin: 12px 0; }
  input { width: 100%; min-width: 0; }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    .proxy .line.header { flex-wrap: nowrap; }
    .header, summary, .link { min-height: 44px; }
    summary { font-size: 14px; }
    .wrap { gap: 5px; }
    .wrap button { flex: auto; padding-inline: 8px; }
    .panel { padding-inline: 6px; }
    input { min-height: 44px; }
  }
</style>
