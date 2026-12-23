<script lang="ts">
  import { ArrowDownLeft, ArrowUpRight, CircleAlert, CircleCheck, FolderSync, LoaderCircle } from '@lucide/svelte';
  import { devices as link, finished, transferLabel, transferProgress, type Transfer } from '../lib/devices.svelte.ts';
  import { ws } from '../lib/workspace.svelte.ts';
  import { panel } from '../lib/terminal.svelte.ts';
  import { errorText } from '../lib/types.ts';
  let { transfer: t }: { transfer: Transfer } = $props();
  const peer = $derived(link.state?.devices.find((p) => p.key === t.key));
  const preview = $derived(t.preview);
  const done = $derived(t.status === 'Готово');
  const applying = $derived(t.status === 'Применяем изменения');
  const pending = $derived(t.status === 'Принять копию?');
  const busy = $derived(!!preview && (ws.changing || !!panel.count || ws.indexing === preview.destination || ws.projects.some((p) => p.cwd === preview.destination && p.busy)));
  let operation = $state('');
  let error = $state('');
  const size = (n: number) => n < 1024 ? `${n} Б` : n < 1048576 ? `${Math.ceil(n / 1024)} КиБ` : `${(n / 1048576).toFixed(1)} МиБ`;
  async function act(op: 'receive' | 'dismiss' | 'open' | 'applySync') {
    if (operation || applying) return;
    operation = op;
    error = '';
    try {
      if (op === 'open') await link.importProject(t);
      else if (op === 'dismiss') await link.dismiss(t);
      else await link.command(op, { key: t.key, code: t.id });
    } catch (e) {
      error = errorText(e);
    } finally { operation = ''; }
  }
</script>

<section class="transfer" class:done class:failed={t.failed || preview?.conflicts}>
  <div class="identity">
    {#if t.failed || preview?.conflicts}<CircleAlert size={20} />
    {:else if done}<CircleCheck size={20} />
    {:else if t.sync}<FolderSync size={20} />
    {:else if t.receive}<ArrowDownLeft size={20} />{:else}<ArrowUpRight size={20} />{/if}
    <div><strong>{t.name}</strong><small>{t.receive ? 'От' : 'Кому:'} {peer?.name ?? t.key.slice(0, 12)} · {t.sync ? 'Синхронизация' : t.history ? 'Копия с историей' : 'Копия'} · LAN</small></div>
  </div>
  <div class="stage">
    <span role="status">{transferLabel(t)}</span>
    {#if t.size}<small>{!finished(t) && !pending ? `${size(t.offset)} / ` : ''}{size(t.size)}</small>{/if}
  </div>
  {#if !finished(t) && !pending && !preview}
    <div class="meter">
      {#if t.size && t.offset < t.size}
        <progress aria-label="Передача проекта" max={t.size} value={t.offset}></progress><b>{transferProgress(t)}%</b>
      {:else}<progress aria-label={t.status}></progress>{/if}
    </div>
    {#if t.status === 'Ждём принятия'}<p>На втором устройстве откройте «Устройства» и примите предложение.</p>
    {:else if t.status === 'Ждём проверки изменений'}<p>Файлы отправлены. На втором устройстве проверьте список и подтвердите изменения.</p>
    {:else if t.status === 'Ожидание LAN'}<p>Передача продолжится в общей локальной сети. Оставьте оба приложения открытыми.</p>{/if}
  {/if}
  {#if pending}
    <p>{t.sync ? 'Сначала скачаем файлы для сравнения. Для записи потребуется отдельное подтверждение.' : 'Сохраним в отдельной папке. Проект не запустится без вашего разрешения.'}</p>
  {:else if preview}
    <code>{preview.destination}</code>
    <p>Новых: {preview.added} · Изменено: {preview.changed} · Конфликтов: {preview.conflicts}</p>
    {#if preview.kept}<p>Удалены на источнике, останутся здесь: {preview.kept}.</p>{/if}
    {#if preview.conflicts}<p class="problem">Есть локальные изменения. Запись заблокирована. Сверьте файлы или запросите отдельную копию.</p>{/if}
    {#each preview.sample as file}<code>{file}</code>{/each}
    {#if busy}<p>Дождитесь окончания работы в проекте и закройте вкладки терминала.</p>
    {:else if !preview.conflicts}<p>Остановите внешние редакторы. Применяйте только доверенный код. Git и чаты не изменятся.</p>{/if}
  {:else if t.receive && done && !t.sync}
    <p>Открытие может запустить код и расширения проекта. {ws.local ? '' : 'Сначала включите локальный Pi.'}</p>
    <code>{t.path}</code>
  {:else if !t.receive && done && !t.sync}
    <p>Получатель подтвердил сохранение копии.{peer?.projectSync ? ' Для новых изменений выберите «Синхронизировать» в меню проекта.' : ''}</p>
  {/if}
  {#if error}<p class="problem" role="alert">{error}</p>{/if}
  <div class="buttons">
    {#if pending}
      <button class="primary compact" disabled={!!operation} onclick={() => act('receive')}>{t.sync ? 'Сравнить файлы' : 'Принять по LAN'}</button>
    {:else if preview && !preview.conflicts}
      <button class="primary compact" disabled={!!operation || applying || busy} onclick={() => act('applySync')}>
        {applying ? 'Применяем…' : preview.added + preview.changed ? 'Применить изменения' : 'Подтвердить'}
      </button>
    {:else if t.receive && done && !t.sync}
      <button class="secondary compact" disabled={!!operation || !ws.local || ws.changing} onclick={() => act('open')}>
        {#if operation === 'open'}<LoaderCircle class="spin" size={15} /> Открываем…{:else}Доверяю, открыть{/if}
      </button>
    {/if}
    {#if !applying}<button class="link" disabled={!!operation} onclick={() => act('dismiss')}>{finished(t) ? 'Скрыть' : pending ? 'Отклонить' : 'Отменить'}</button>{/if}
  </div>
</section>

<style>
  .transfer { display: grid; min-width: 0; gap: 9px; padding: 14px; background: var(--raised); border: 1px solid var(--tint-edge); border-radius: var(--radius-panel); overflow-wrap: anywhere; flex: none; }
  .identity, .buttons, .meter, .stage { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .identity > div { min-width: 0; }
  .identity :global(svg), .stage span { color: var(--accent); }
  .identity :global(svg) { flex-shrink: 0; }
  .done :global(svg), .done .stage span { color: var(--green); }
  .failed :global(svg), .failed .stage span, .problem { color: var(--danger); }
  .stage { justify-content: space-between; flex-wrap: wrap; gap: 3px; }
  small, code, p { display: block; margin: 0; font-size: 13px; line-height: 1.5; color: var(--sub); }
  code { font-size: 12px; user-select: text; }
  .buttons { flex-wrap: wrap; }
  .buttons button { min-height: 42px; white-space: normal; }
  small, b { font-variant-numeric: tabular-nums; }
  progress { flex: 1; width: 0; height: 9px; accent-color: var(--accent); }
</style>
