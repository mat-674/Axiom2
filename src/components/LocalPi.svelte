<script lang="ts">
  import { CircleAlert, CircleCheck, Download, HardDrive, LoaderCircle, Play, RotateCw, Square, Trash2 } from '@lucide/svelte';
  import { ws } from '../lib/workspace.svelte.ts';
  import { devices } from '../lib/devices.svelte.ts';
  import { errorText } from '../lib/types.ts';
  import { mib, vmState } from '../lib/mobile-vm.ts';

  const r = $derived(ws.runtimes);
  const vm = $derived(vmState(r));
  const installed = $derived(r.image === 'installed');
  const hasDisk = $derived(installed || r.image === 'partial');
  let confirm = $state<'remove' | 'reinstall'>();
  let problem = $state('');
  const error = $derived(problem || ws.vmProblem || vm.error);
  async function run(op: 'start' | 'stop' | 'remove' | 'reinstall') {
    confirm = undefined;
    problem = '';
    try {
      await ws.controlVM(op);
    } catch (e) {
      problem = errorText(e);
    }
  }
  function useLocal() {
    devices.local();
    ws.devicesOpen = false;
    if (!ws.active && !ws.recent.length) void ws.chooseFolder();
    else if (ws.active && !ws.ready) void ws.active.focus();
  }
</script>

<section aria-label="Локальный Pi" class="vm">
  <div class="state" class:ready={r.bundled} class:failed={!!vm.error}>
    <div class="identity">
      <div class="symbol">
        {#if r.starting}<LoaderCircle class="spin" size={23} />
        {:else if r.bundled}<CircleCheck size={23} />
        {:else if vm.error}<CircleAlert size={23} />
        {:else}<HardDrive size={23} />{/if}
      </div>
      <div>
        <small>Alpine Linux · ARM64 · Pi {r.version}</small>
        <h3 role="status">{vm.title}</h3>
      </div>
    </div>
    {#if r.starting}
      {#if vm.percent !== undefined}
        <progress aria-label={vm.title} max="100" value={vm.percent}></progress>
        <div class="row"><span>{vm.count}</span><strong>{vm.percent}%</strong></div>
      {:else}
        <progress aria-label={vm.title}></progress>
      {/if}
      {#if !r.stopping && r.status === 'npm' && !r.done}
        <p>Подготовка npm и загрузка пакетов. Счётчик изменится после распаковки первого пакета. Оставьте приложение открытым.</p>
      {:else}
        <p>{r.stopping ? 'Дождитесь остановки виртуальной машины.' : !installed ? 'Оставьте приложение открытым. Установка может занять несколько минут.' : 'Запускаем систему на телефоне.'}</p>
      {/if}
    {:else if !r.bundled && !installed}
      <p>{hasDisk ? 'Повторный запуск продолжит установку на этом диске.' : 'Для первой установки нужен интернет. Скачаем инструменты Linux и Pi. Компьютер не нужен.'}</p>
    {:else if r.bundled}
      <p>Проекты и чаты открываются на телефоне. Для запросов к облачной модели понадобится интернет.</p>
    {:else}
      <p>Образ сохранён. Повторно скачивать пакеты не нужно.</p>
    {/if}
    {#if error}<p class="problem" role="alert">{error}</p>{/if}
    {#if !confirm}
      {#if r.bundled}
        <button class="primary" disabled={ws.vmPending} onclick={useLocal}><Play size={16} />{ws.active ? 'Вернуться в чат' : ws.recent.length ? 'Перейти к проектам' : 'Создать проект'}</button>
      {/if}
      {#if r.starting || r.bundled}
        <button class="secondary" disabled={ws.vmPending || r.stopping} onclick={() => run('stop')}>
          <Square size={15} />{r.stopping ? 'Останавливаем…' : r.bundled ? 'Остановить Linux' : installed ? 'Отменить запуск' : 'Прервать установку'}
        </button>
      {:else}
        <button class="primary" disabled={ws.vmPending} onclick={() => run('start')}>
          {#if installed}<Play size={17} />{:else}<Download size={18} />{/if}
          {vm.error ? 'Повторить запуск' : installed ? 'Запустить Linux и Pi' : hasDisk ? 'Продолжить установку' : 'Установить и запустить'}
        </button>
      {/if}
    {/if}
  </div>
  <h4>Образ Linux</h4>
  <div class="row"><span>Занято на телефоне</span><strong>{mib(r.diskBytes ?? 0)}</strong></div>
  <div class="row"><span>Лимит диска</span><strong>4 ГиБ</strong></div>
  <div class="row"><span>Память при запуске</span><strong>1 408 МиБ</strong></div>
  <p>Диск растёт по мере записи. Проекты, история чатов и ключи Axiom2 хранятся отдельно.</p>
  {#if hasDisk && !r.starting}
    {#if r.bundled}
      <small>Чтобы переустановить или удалить образ, остановите Linux.</small>
    {:else if confirm}
      <div class="confirm">
        <h4>{confirm === 'remove' ? 'Удалить образ?' : 'Переустановить образ?'}</h4>
        <p>Пакеты, настройки и файлы Linux вне /work будут удалены безвозвратно. Проекты, чаты и ключи Axiom2 останутся.{confirm === 'reinstall' ? ' Для новой установки нужен интернет.' : ''}</p>
        <button class="secondary danger" onclick={() => confirm && run(confirm)}>{confirm === 'remove' ? 'Да, удалить образ' : 'Да, переустановить'}</button>
        <button class="ghost" onclick={() => (confirm = undefined)}>Отмена</button>
      </div>
    {:else}
      <div class="manage">
        <button class="secondary" disabled={ws.vmPending} onclick={() => (confirm = 'reinstall')}><RotateCw size={16} />Переустановить</button>
        <button class="ghost danger" disabled={ws.vmPending} onclick={() => (confirm = 'remove')}><Trash2 size={16} />Удалить</button>
      </div>
    {/if}
  {/if}
</section>

<style>
  .vm, .state, .confirm { display: grid; gap: 12px; min-width: 0; }
  .vm { padding: 4px 0 10px; }
  .state, .confirm { padding: 16px; border: 1px solid var(--edge); border-radius: 20px; background: var(--raised); }
  .identity, .row, .manage { display: flex; align-items: center; gap: 12px; }
  .symbol { flex: none; display: grid; place-items: center; width: 44px; height: 44px; background: var(--tint); color: var(--accent); border-radius: 14px; }
  .ready .symbol { color: var(--green); }
  .failed .symbol, .problem, .danger { color: var(--danger); }
  h3, h4, p { margin: 0; }
  h3 { font-size: 17px; margin-top: 3px; }
  .vm > h4 { margin: 10px 0 2px; }
  h4 { font-size: 15px; }
  .row { justify-content: space-between; font-variant-numeric: tabular-nums; font-size: 14px; color: var(--sub); }
  strong { color: var(--fg); font-weight: 550; }
  small, p { color: var(--muted); line-height: 1.5; font-size: 13px; }
  p { font-size: 14px; user-select: text; }
  button { min-height: 46px; gap: 8px; border-radius: 14px; white-space: normal; }
  .manage { flex-wrap: wrap; gap: 4px; }
  .manage button { flex: 1 0 auto; }
  progress { display: block; width: 100%; height: 7px; border: 0; border-radius: 7px; overflow: hidden; accent-color: var(--accent); }
  progress::-webkit-progress-bar { background: var(--tint); }
  progress::-webkit-progress-value { background: var(--accent); border-radius: 7px; }
  progress:indeterminate { background: var(--tint); }
</style>
