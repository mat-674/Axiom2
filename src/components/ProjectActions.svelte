<script lang="ts">
  import { ArrowLeft, ChevronRight, Folder, FolderMinus, FolderSync, LoaderCircle, MonitorSmartphone, Send, X } from '@lucide/svelte';
  import { ws, type Project } from '../lib/workspace.svelte.ts';
  import { basename, errorText } from '../lib/types.ts';
  import { devices as link, finished, type Peer } from '../lib/devices.svelte.ts';
  import Modal from './Modal.svelte';
  import TransferCard from './TransferCard.svelte';
  let { path, project, close, remove, manage, blocked }: {
    path: string; project?: Project; close: () => void; remove: () => void; manage: () => void; blocked: boolean;
  } = $props();
  let mode = $state<'copy' | 'sync'>();
  let key = $state('');
  let history = $state(false);
  let pending = $state(false);
  let problem = $state('');
  const peers = $derived(link.state?.devices ?? []);
  const peer = $derived(peers.find((p) => p.key === key));
  const ready = $derived(project?.chats.some((c) => c.ready));
  const transfers = $derived(link.transfers.filter((t) => t.project === path && !t.receive));
  const online = (p: Peer) => p.via === 'LAN' && !p.quiet && link.state?.settings.enabled;
  function reason(p: Peer) {
    if (!online(p)) return p.quiet ? 'Нет ответа' : p.via ? `${p.via} · нужна LAN` : 'Не в сети';
    if (transfers.some((t) => t.key === p.key && !finished(t))) return 'Идёт передача';
    if (mode === 'sync' && !p.projectSync) return 'Обновите Axiom2';
    if (mode === 'sync' && !link.copyId(path, p.key)) return 'Сначала отправьте копию';
    return '';
  }
  function back() {
    problem = '';
    if (key) key = '';
    else if (mode) mode = undefined;
    else close();
  }
  async function send() {
    if (blocked || !ready || !peer || reason(peer) || pending) return;
    pending = true;
    problem = '';
    try {
      await link.offer(path, key, history, mode === 'sync');
      mode = undefined;
      key = '';
      history = false;
    } catch (e) { problem = errorText(e); }
    finally { pending = false; }
  }
</script>

<Modal label={`Действия проекта: ${basename(path)}`} close={back} pull>
  <div class="project-actions">
    <header>
      {#if mode}<button class="icon" aria-label="Назад" onclick={back}><ArrowLeft size={19} /></button>
      {:else}<Folder size={21} />{/if}
      <div class="grow"><h2>{basename(path)}</h2><small>{mode === 'sync' ? 'Синхронизация · LAN' : mode ? 'Передача копии · LAN' : path}</small></div>
      <button class="icon" aria-label="Закрыть действия проекта" onclick={close}><X size={18} /></button>
    </header>
    {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
    {#if !mode}
      {#each transfers as t (t.id)}<TransferCard transfer={t} />{/each}
      <button class="option" onclick={() => (mode = 'copy')}>
        <Send size={19} /><span>Передать проект<small>Новая копия с Git и, по желанию, чатами</small></span><ChevronRight size={17} />
      </button>
      <button class="option" onclick={() => (mode = 'sync')}>
        <FolderSync size={19} /><span>Синхронизировать<small>Обновить файлы в переданной копии</small></span><ChevronRight size={17} />
      </button>
      <button class="option remove" disabled={blocked} onclick={remove}><FolderMinus size={19} />Убрать проект из списка</button>
    {:else if !key}
      <h3>Куда {mode === 'copy' ? 'передать проект' : 'отправить изменения'}?</h3>
      {#if !link.state?.settings.enabled}<p>Включите связь в разделе «Сеть» на обоих устройствах.</p>
      {:else if !peers.length}<p>Свяжите устройства по QR-коду. Для передачи нужна одна локальная сеть.</p>
      {:else}
        {#each peers as p (p.key)}
          <button class="option peer" disabled={!!reason(p)} onclick={() => { key = p.key; history = false; }}>
            <MonitorSmartphone size={20} /><span>{p.name}<small>{reason(p) || `LAN · ${p.key.slice(0, 8)}`}</small></span><ChevronRight size={18} />
          </button>
        {/each}
        {#if mode === 'sync' && !peers.some((p) => link.copyId(path, p.key))}
          <p>Связь с копией появится, когда получатель подтвердит первую передачу.</p>
          <button class="secondary" onclick={() => (mode = 'copy')}>Передать копию</button>
        {/if}
      {/if}
      <button class="link" onclick={manage}>Управление устройствами</button>
    {:else}
      <div class="route"><MonitorSmartphone size={18} /><strong>{link.state?.settings.name} → {peer?.name ?? 'Устройство отключено'}</strong></div>
      {#if mode === 'sync'}
        <p>Отправим рабочие файлы без .git и чатов. На втором устройстве можно сравнить изменения и подтвердить запись. Удалять файлы и затирать местные правки не будем.</p>
      {:else}
        <p>Отдельная копия папки вместе с Git. Существующие проекты не изменятся.</p>
        <label><input type="checkbox" bind:checked={history} />Добавить историю Pi</label>
      {/if}
      <p>В файлах{mode === 'copy' ? ' и истории' : ''} могут быть секреты. Сохраните изменения и остановите запись в проект перед отправкой.</p>
      {#if peer && reason(peer)}<p class="problem">{reason(peer)}</p>{/if}
      {#if !ready && !blocked}
        <p>Для передачи откройте доверенный проект. Запустится локальный Pi.</p>
        <button class="secondary" onclick={() => ws.connect(path)}>Открыть проект</button>
      {:else}
        {#if blocked}<small>Дождитесь завершения работы в этом проекте.</small>{/if}
        <button class="primary" disabled={!peer || !!reason(peer) || blocked || pending || !ready} onclick={send}>
          {#if pending}<LoaderCircle class="spin" size={17} />{:else}<Send size={17} />{/if}
          {mode === 'sync' ? 'Отправить изменения' : 'Отправить копию'}
        </button>
      {/if}
    {/if}
  </div>
</Modal>

<style>
  .project-actions { display: grid; grid-template-columns: minmax(0,1fr); gap: 12px; padding: 20px; overflow-wrap: anywhere; min-width: 0; }
  header, .option, label, .route { display: flex; align-items: center; gap: 12px; }
  header { gap: 9px; margin-bottom: 4px; }
  h2, h3, p { margin: 0; }
  h2 { font-size: 18px; }
  h3 { font-size: 15px; }
  small, p { color: var(--sub); line-height: 1.5; font-weight: 400; }
  small { display: block; font-size: 13px; }
  header small { max-height: 4.5em; overflow-y: auto; user-select: text; }
  button { min-height: 44px; white-space: normal; }
  button.icon { width: 44px; flex: none; }
  .option { width: 100%; padding: 9px 5px; text-align: left; justify-content: flex-start; font-size: 15px; font-weight: 550; }
  .option span { flex: 1; min-width: 0; }
  .option :global(svg:first-child), .route :global(svg) { color: var(--accent); }
  .peer, .route { padding: 12px; background: var(--raised); border-radius: var(--radius-panel); }
  .option:enabled:hover { background: var(--hover); }
  .remove { border-top: 1px solid var(--line); border-radius: 0; color: var(--sub); font-weight: 450; }
  .remove :global(svg:first-child) { color: inherit; }
  .problem { color: var(--danger); }
  label { min-height: 46px; cursor: pointer; }
  input { width: 20px; height: 20px; accent-color: var(--accent); }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    .project-actions { padding: 0 17px 20px; gap: 9px; }
    .option { min-height: 56px; }
  }
</style>
