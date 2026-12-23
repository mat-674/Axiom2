<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import TransferCard from './TransferCard.svelte';
  import { Camera, Check, ChevronDown, Copy, Laptop, MonitorSmartphone, QrCode, ScanLine, Signal, Smartphone, X } from '@lucide/svelte';
  import QrCamera from './QrCamera.svelte';
  import LocalPi from './LocalPi.svelte';
  import { devices as link, type Settings } from '../lib/devices.svelte.ts';
  import { ws } from '../lib/workspace.svelte.ts';
  import { errorText } from '../lib/types.ts';
  import { pageTurn, selection } from '../lib/motion.ts';
  import Modal from './Modal.svelte';
  let { engine, narrow, showLinux }: { engine: () => void; narrow: boolean; showLinux: boolean } = $props();
  const info = $derived(link.state);
  const tabs = ['Связь', 'Сеть', 'Локальный Pi'] as const;
  type Tab = (typeof tabs)[number];
  let current = $state<Tab>(untrack(() => (showLinux ? 'Локальный Pi' : 'Связь')));
  let sheet: HTMLDivElement;
  function tab(value: Tab) {
    camera = false;
    current = value;
    sheet.scrollTop = 0;
  }
  const network = $derived(!narrow || current === 'Сеть');
  const contacts = $derived(!narrow || current === 'Связь');
  const local = $derived(!narrow || current === 'Локальный Pi');
  let prefs = $state<Settings>();
  let invite = $state('');
  let qr = $state('');
  let expires = 0;
  let code = $state('');
  let camera = $state(false);
  let note = $state('');
  let problem = $state('');
  let busy = $state(false);
  let metrics = $state('');
  let diagnostic = $state(false);
  $effect(() => {
    if (!ws.runtimes.android || !diagnostic || !network) return;
    function measure() {
      const bounds = (window as Window & { __axiomBounds?: number[] }).__axiomBounds;
      metrics = `WebView ${innerWidth}×${innerHeight} · видимо ${Math.round(visualViewport?.height || innerHeight)} · Android ${bounds ? `${bounds[0]}×${bounds[1]} px · верх ${bounds[2]} · низ ${bounds[3]} · IME ${bounds[4]}` : 'ожидание размеров'}`;
    }
    measure();
    window.addEventListener('axiom-viewport', measure);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('axiom-viewport', measure);
      window.removeEventListener('resize', measure);
    };
  });
  let confirm = $state('');
  let expandedPeer = $state('');
  let copied = $state(false);
  let scan = $state<HTMLInputElement>()!;
  const fingerprint = (k: string) => k.slice(0, 16).match(/.{4}/g)?.join(' · ');
  const joining = $derived(invitation(code));
  function invitation(value: string) {
    try {
      const key = JSON.parse(value.trim().slice(7)).key;
      if (value.trim().startsWith('axiom2:') && typeof key === 'string' && /^[a-f0-9]{64}$/.test(key))
        return fingerprint(key);
    } catch {
      /* The invitation may still be incomplete. */
    }
  }
  function scanned(value: string) {
    if (!invitation(value)) return false;
    code = value.trim();
    note = 'Сверьте отпечаток и нажмите «Связать».';
    return true;
  }
  const fullAccess =
    'Полный доступ к Pi: все чаты и история, добавление папок, запуск расширений и выполнение команд с правами Pi.';
  const pairingAccess =
    'Полный доступ в обе стороны: все чаты и история, добавление папок, запуск расширений и выполнение команд с правами Pi.';
  $effect(() => {
    if (!info || prefs) return;
    prefs = { ...info.settings };
    if (!info.settings.enabled && !link.transfers.length && current === 'Связь') current = 'Сеть';
  });
  function close() {
    ws.devicesOpen = false;
  }
  function clear() {
    window.clearTimeout(expires);
    invite = qr = '';
    copied = false;
  }
  onDestroy(() => {
    if (invite) void link.command('cancel').catch(() => {});
    clear();
  });
  async function run(fn: () => Promise<unknown>) {
    if (busy) return;
    busy = true;
    problem = note = link.issue = '';
    try {
      await fn();
    } catch (e) {
      problem = errorText(e);
    } finally {
      busy = false;
    }
  }
  async function save() {
    await link.command('configure', { settings: prefs });
    clear();
    link.transfers = link.transfers.filter((t) => t.status === 'Готово');
    note = 'Сеть настроена';
    if (narrow && prefs?.enabled) tab('Связь');
  }
  async function create() {
    const { default: qrcode } = await import('qrcode-generator');
    clear();
    invite = await link.command<string>('invite');
    const q = qrcode(0, 'M');
    q.addData(invite, 'Byte');
    q.make();
    qr = q.createDataURL(5, 20);
    expires = window.setTimeout(clear, 120000);
  }
  async function join() {
    await link.command('join', { code: code.trim() });
    code = '';
    note = 'Подтвердите сопряжение на другом устройстве.';
  }
  async function read(file: File) {
    const img = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    const ratio = Math.min(1, 1800 / Math.max(img.width, img.height));
    canvas.width = Math.round(img.width * ratio);
    canvas.height = Math.round(img.height * ratio);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    img.close();
    const { default: decode } = await import('jsqr');
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const result = decode(data.data, data.width, data.height);
    if (!result) throw Error('QR-код не распознан. Выберите другой снимок или вставьте код.');
    if (!scanned(result.data)) throw Error('На фото нет кода Axiom2');
  }
</script>

<Modal label="Устройства" {close} pull>
  <div class="devices">
    <div class="device-head">
      <div class="line">
        <h2 class="grow">Устройства</h2>
        {#if !narrow}<small>Link 2</small>{/if}
        <button class="icon" aria-label="Закрыть" onclick={close}><X size={19} /></button>
      </div>
      {#if narrow}
        <div class="tabs" role="group" aria-label="Раздел устройств" use:selection={current}>
          {#each (import.meta.env.VITE_NETWORK_ONLY === '1' ? tabs.slice(0, 2) : tabs) as item}
            <button aria-pressed={current === item} onclick={() => tab(item)}>{item}
              {#if item === 'Связь' && link.attention}<b>!</b>{/if}
            </button>
          {/each}
        </div>
      {/if}
    </div>
    <div class="device-body" bind:this={sheet} use:pageTurn={tabs.indexOf(current)}>
    <div class="line" hidden={narrow && !contacts}>
      <button
        class="local"
        onclick={() => {
          link.local();
          close();
        }}
      >
        {#if ws.runtimes.android}<Smartphone size={17} />{:else}<Laptop size={17} />{/if}
        <span class="ellipsis">{info?.settings.name || 'Это устройство'}</span>{#if !link.selected}<Check
            size={15}
          />{/if}
      </button><small>Это устройство</small>
    </div>
    {#if info && contacts}<code>{fingerprint(info.key)}</code>{/if}
    {#if local && ws.runtimes.android && import.meta.env.VITE_NETWORK_ONLY !== '1'}
      <LocalPi />
    {:else if local}
      <button
        class="link"
        onclick={() => {
          close();
          engine();
        }}
      >
        {ws.local ? 'Настроить локальный Pi' : 'Включить локальный Pi'}
      </button>
    {/if}
    {#if contacts || network}
    {#if problem || link.issue}<p class="problem" role="alert">{problem || link.issue}</p>{:else if note}<p
        role="status"
      >
        {note}
      </p>{/if}
    {#if !info}
      {#if link.issue}
        <button class="secondary compact" onclick={() => link.start()}>Перезапустить Axiom Link</button>
      {:else}
        <p role="status">Запускаем Axiom Link…</p>
      {/if}
    {:else if prefs}
      {#if narrow && contacts && !info.settings.enabled}
        <p>Включите связь на обоих устройствах, чтобы открыть чаты или связать новую пару.</p>
        <button class="primary" onclick={() => tab('Сеть')}>Настроить сеть</button>
      {/if}
      {#if contacts}
      {#each info.pending as remote (remote.key)}
        <section>
          <strong>Связать с «{remote.name}»?</strong>
          <p>Сверьте отпечаток на втором устройстве до подтверждения. {pairingAccess}</p>
          <code>{fingerprint(remote.key)}</code>
          <div class="line">
            <button
              class="primary compact"
              onclick={() =>
                run(async () => {
                  await link.command('accept', { key: remote.key });
                  clear();
                })}
            >
              Подтвердить
            </button>
            <button
              class="ghost compact"
              onclick={() =>
                run(async () => {
                  await link.command('cancel');
                  clear();
                })}
            >
              Отклонить
            </button>
          </div>
        </section>
      {/each}
      {#each link.transfers as t (t.id)}<TransferCard transfer={t} />{/each}
      {#if info.devices.length && ws.local}
        <p>Передача и синхронизация по LAN — в меню «⋯» рядом с папкой проекта.</p>
      {/if}
      {#each info.devices as peer (peer.key)}
        <section class="peer" class:active={peer.key === link.selected}>
          <div class="line">
            {#if narrow}<MonitorSmartphone size={19} />{/if}
            <strong class="ellipsis grow">{peer.name}</strong><small class:online={!!peer.via && !peer.quiet}>
              {#if peer.quiet}Нет ответа
              {:else if peer.via}<Signal size={15} />{peer.via}{peer.ms ? ` · ${peer.ms} мс` : ''}
              {:else}Не в сети{/if}
            </small>
          </div>
          <code>{fingerprint(peer.key)}</code>
          <div class="line">
            <button
              class={narrow ? 'primary' : 'secondary compact'}
              disabled={!peer.via || !peer.remote}
              onclick={() => link.choose(peer.key)}
            >
              {narrow && peer.key === link.selected ? 'Вернуться' : 'Открыть чаты'}
            </button>
            <small>
              {peer.via
                ? peer.remote >= 2
                  ? 'Управление Pi'
                  : peer.remote
                    ? 'Просмотр'
                    : 'Доступ не выдан'
                : ''}
            </small>
          </div>
          {#if narrow}
            <button
              class="permissions"
              aria-expanded={expandedPeer === peer.key}
              onclick={() => {
                expandedPeer = expandedPeer === peer.key ? '' : peer.key;
                confirm = '';
              }}
            >
              Доступ ко мне: {peer.access === 2 ? 'полный' : peer.access ? 'просмотр' : 'закрыт'}
              <ChevronDown size={16} />
            </button>
          {/if}
          {#if !narrow || expandedPeer === peer.key}
          <label>
            Доступ этого устройства ко мне
            <select
              value={peer.access}
              onchange={(e) => {
                const access = Number(e.currentTarget.value);
                if (access >= 2) {
                  confirm = 'allow' + peer.key;
                  e.currentTarget.value = String(peer.access);
                } else void run(() => link.command('allow', { key: peer.key, access }));
              }}
            >
              <option value={0}>Закрыт</option><option value={1}>Просмотр чатов</option><option value={2}>
                Полный доступ
              </option>
            </select>
          </label>
          {#if peer.access === 1}<p>
              Доступны открытые чаты и результаты инструментов. Они могут содержать конфиденциальные данные.
            </p>{/if}
          {#if peer.access === 2 && (!peer.library || !peer.folders) && confirm !== 'allow' + peer.key}
            <p>
              {peer.library
                ? 'Можно выбирать проекты из списка, но нельзя добавлять папки.'
                : 'Пока доступны только открытые проекты.'}
              {fullAccess}
            </p>
            <button
              class="primary compact"
              onclick={() => run(() => link.command('allow', { key: peer.key, access: 2 }))}
            >
              Разрешить все проекты
            </button>
          {/if}
          {#if confirm === 'allow' + peer.key}
            <p class="problem">
              {fullAccess} История может кешироваться на подключённом устройстве.
            </p>
            <button
              class="primary compact"
              onclick={() =>
                run(async () => {
                  await link.command('allow', { key: peer.key, access: 2 });
                  confirm = '';
                })}
            >
              Разрешить управление
            </button>
          {:else if confirm === 'revoke' + peer.key}
            <button
              class="secondary compact"
              onclick={() =>
                run(async () => {
                  await link.command('revoke', { key: peer.key });
                  confirm = '';
                })}
            >
              Отозвать доступ и забыть
            </button>
          {:else}
            <button class="link" onclick={() => (confirm = 'revoke' + peer.key)}>Забыть</button>
          {/if}
          {#if confirm.endsWith(peer.key)}<button class="ghost compact" onclick={() => (confirm = '')}>
              Отмена
            </button>{/if}
          {:else if peer.access === 2 && (!peer.library || !peer.folders)}
            <button class="link" onclick={() => (expandedPeer = peer.key)}>Настроить доступ к проектам</button>
          {/if}
        </section>
      {/each}
      {#if info.settings.enabled}
        <section>
          <h3>Сопряжение</h3>
          <p>
            Код действует 2 минуты. {pairingAccess} Ограничить доступ можно в карточке устройства.
          </p>
          {#if invite}
            <img class="qr" src={qr} alt="Одноразовый QR-код" />
            <div class="line">
              <button
                class="link"
                onclick={() =>
                  run(async () => {
                    await navigator.clipboard.writeText(invite);
                    copied = true;
                  })}
              >
                <Copy size={14} />{copied ? 'Скопировано' : 'Скопировать код'}
              </button>
              <button
                class="link"
                onclick={() =>
                  run(async () => {
                    await link.command('cancel');
                    clear();
                  })}
              >
                Отменить
              </button>
            </div>
          {:else}
            {#if camera && contacts}
              <QrCamera accept={scanned} close={() => (camera = false)} fail={(message) => { camera = false; problem = message; }} />
            {:else}
            {#if ws.runtimes.android}<button class="secondary" disabled={busy} onclick={() => { problem = note = ''; camera = true; }}>
              <Camera size={16} /> Сканировать камерой
            </button>{/if}
            <div class="line">
              <button class="secondary compact" onclick={() => run(create)}>
                <QrCode size={15} />Мой QR-код
              </button>
              <button class="secondary compact" onclick={() => scan.click()}>
                <ScanLine size={15} />Считать фото
              </button>
            </div>
            <input
              hidden
              type="file"
              accept="image/*"
              bind:this={scan}
              onchange={() => {
                const file = scan.files?.[0];
                scan.value = '';
                if (file) void run(() => read(file));
              }}
            />
            {/if}
            {#if joining}<p>Сверьте отпечаток устройства: <code>{joining}</code></p>{/if}
            <div class="line">
              <input
                aria-label="Код сопряжения"
                placeholder="Вставьте код axiom2:…"
                bind:value={code}
              /><button class="link" disabled={!joining || busy || camera} onclick={() => run(join)}>Связать</button>
            </div>
          {/if}
        </section>
      {/if}
      {/if}
      <section class="network" hidden={!network}>
        {#if !narrow}<h3>Сеть</h3>{/if}
        <label>Имя устройства<input bind:value={prefs.name} maxlength="40" /></label>
        <label class="check">
          <input type="checkbox" bind:checked={prefs.enabled} />Связь с устройствами по LAN
        </label>
        {#if prefs.enabled}
          <label class="check">
            <input type="checkbox" bind:checked={prefs.mesh} />Через интернет · Yggdrasil
          </label>
          {#if prefs.mesh}
            <p>
              Публичная сеть без аккаунта. Пиры видят сетевой адрес, соединения между устройствами шифруются.
              Доступность не гарантирована.
            </p>
            <label class="check">
              <input type="checkbox" bind:checked={prefs.direct} />Пробовать Direct · STUN Cloudflare
            </label>
            <label>
              Помогать сети транзитом<select bind:value={prefs.transit}>
                <option value="off">Один пир · минимум транзита</option><option value="charging">
                  Несколько пиров на зарядке
                </option><option value="always">Несколько пиров всегда</option>
              </select>
            </label>
            <details>
              <summary>Публичные пиры · подключено {info.peers}</summary><textarea
                rows="5"
                bind:value={prefs.peers}></textarea>
            </details>
          {/if}
          {#if info.settings.enabled}<code>{info.addresses.join(' · ') || 'Нет локального IPv4'}</code>{/if}
        {/if}
        <button
          class="primary compact"
          disabled={busy}
          onclick={() => {
            if (prefs && !prefs.mesh) prefs.direct = false;
            void run(save);
          }}
        >
          Применить
        </button>
        <p>
          Изменения перезапустят соединения и отменят передачи. Держите Axiom2 открытым на обоих устройствах.
        </p>
        {#if ws.runtimes.android}
          <details bind:open={diagnostic}><summary>Диагностика экрана</summary><small>{metrics}</small></details>
        {/if}
      </section>
    {/if}
    {/if}
    </div>
  </div>
</Modal>

<style>
  .device-body { display: contents; }
  .devices,
  section,
  label {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  .devices {
    padding: 21px 24px;
    overflow: auto;
    overflow-wrap: anywhere;
  }
  section {
    border-top: 1px solid var(--edge);
    padding-top: 16px;
    margin-top: 4px;
  }
  .line,
  .check,
  .local {
    display: flex;
    flex-direction: row;
    align-items: center;
    gap: 9px;
    min-width: 0;
  }
  .line {
    justify-content: space-between;
  }
  .local {
    color: var(--fg);
  }
  label {
    gap: 7px;
    color: var(--sub);
    font-size: 13px;
  }
  .check {
    gap: 10px;
    cursor: pointer;
  }
  .check input {
    accent-color: var(--accent);
    width: 16px;
    height: 16px;
    flex-shrink: 0;
  }
  h2,
  h3,
  p {
    margin: 0;
  }
  h2 {
    font-size: 20px;
  }
  h3 {
    font-size: 15px;
  }
  p,
  small,
  code,
  summary {
    font-size: 12px;
    line-height: 1.55;
    color: var(--muted);
  }
  code {
    user-select: text;
  }
  summary {
    cursor: pointer;
  }
  p.problem {
    color: var(--danger);
  }
  .qr {
    width: min(270px, 100%);
    align-self: center;
    image-rendering: pixelated;
    border-radius: 8px;
  }
  button {
    align-self: flex-start;
  }
  .online { display: inline-flex; gap: 5px; align-items: center; font-variant-numeric: tabular-nums; }
  .online :global(svg) { color: var(--green); }
  @media (max-width: 720px), (pointer: coarse) and (max-width: 960px) {
    .devices {
      height: min(760px, calc(var(--screen) - 54px));
      padding: 0;
      gap: 0;
      overflow: clip;
      min-height: 0;
    }
    .device-head { padding: 0 17px 12px; }
    .device-body {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 0 17px 22px;
      overflow: auto;
      overscroll-behavior: contain;
      scroll-padding-block: 8px 16px;
    }
    .device-body > * { flex-shrink: 0; }
    .device-body .local { font-size: 15px; }
    .device-body > code { margin-top: -10px; font-size: 12px; }
    .tabs { display: flex; padding: 4px; background: var(--input); border-radius: 14px; margin-top: 6px; }
    .tabs button { flex: 1 0 auto; font-size: 13px; color: var(--muted); padding-inline: 5px; }
    .tabs button[aria-pressed='true'] { color: var(--accent); }
    .tabs b { color: var(--accent); }
    .network { border: none; padding: 0; }
    section { padding-top: 16px; gap: 11px; }
    .peer {
      padding: 14px;
      background: var(--writing);
      border: 1px solid var(--line);
      border-radius: 18px;
    }
    .active { border-color: var(--tint-edge); }
    .peer select { background: var(--panel); }
    strong, h3 { font-size: 16px; }
    .devices p, .devices label, .devices button { font-size: 14px; }
    .devices .tabs button { font-size: 13px; }
    .devices p, .devices label { line-height: 1.48; }
    .devices .link { font-size: 13px; }
    .devices .primary { padding-inline: 13px; }
    .devices .check input { width: 20px; height: 20px; }
    @media (max-height: 390px) {
      .device-head { padding-bottom: 6px; }
      .devices { overflow: auto; height: auto; overscroll-behavior: contain; }
      .device-body { overflow: visible; }
    }
    .local {
      max-width: 100%;
      min-width: 0;
    }
    .devices button, .check, .devices summary { min-height: 42px; }
    .devices summary { padding-top: 10px; }
    .devices .icon { width: 42px; }
    .devices .peer .line { gap: 7px; }
    .devices .permissions {
      width: 100%;
      justify-content: space-between;
      text-align: left;
      border-top: 1px solid var(--line);
      border-radius: 0;
      color: var(--sub);
      margin: 3px 0 -7px;
      padding-top: 6px;
    }
    .permissions[aria-expanded=true] :global(svg) { transform: rotate(180deg); }
    .devices .peer .primary { min-height: 46px; }
    .devices .peer .link { min-height: 44px; }
    .devices .peer .link { white-space: normal; }
    .devices .network .primary { align-self: stretch; min-height: 48px; }
    .line {
      flex-wrap: wrap;
    }
    .line input {
      flex: 1;
      min-width: 130px;
    }
  }
</style>
