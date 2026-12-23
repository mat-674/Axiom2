// Exercise the real Svelte views and touch events. Only the Tauri boundary
// and peer replies are simulated; no personal profile or provider is used.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

const server = await createServer({
  server: {
    host: '127.0.0.1',
    port: 0,
    strictPort: false,
    hmr: false,
    // Parallel device tests keep locked WebView profiles in .tmp on Windows.
    watch: { ignored: ['**/.tmp/**'] },
  },
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const cdp = await page.context().newCDPSession(page);
  const errors = [];
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error(e);
  });
  page.setDefaultTimeout(10000);
  await page.goto(server.resolvedUrls.local[0], { timeout: 90000 });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const bounds = (selector) => page.locator(selector).boundingBox();
  const back = () => page.evaluate(() => window.androidBack());
  const snap = async (label) => {
    await page.evaluate(() => document.fonts.ready);
    const issues = await page.evaluate(() =>
      [
        ...document.querySelectorAll(
          '.shell,main > header,.home,.choices,.entry,.sidebar,.projects,dialog .surface,.device-body,.tabs,.history,.controls,.composer,.context-title,.project-actions,.transfer,.layout aside,.layout .body,.package,.proxy,.editor .scroll,.editor fieldset,.bottom button',
        ),
      ]
        .filter((e) => e.clientWidth && e.scrollWidth > e.clientWidth + 1)
        .map((e) => [e.className, e.scrollWidth, e.clientWidth]),
    );
    assert.deepEqual(issues, [], label);
    if (process.env.MOBILE_SHOTS) {
      mkdirSync('.tmp/mobile-ui', { recursive: true });
      await page.screenshot({ path: `.tmp/mobile-ui/${label}.png`, animations: 'disabled' });
    }
  };
  const pull = async (selector, dx, dy) => {
    const rect = await bounds(selector);
    const touch = (type, fraction) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints:
          fraction == null
            ? []
            : [
                {
                  x: Math.round(rect.x + rect.width * 0.65 + dx * fraction),
                  y: Math.round(rect.y + rect.height / 2 + dy * fraction),
                },
              ],
      });
    await touch('touchStart', 0);
    for (let i = 1; i <= 8; i++) await touch('touchMove', i / 8);
    await touch('touchEnd');
  };
  await page.locator('.home').waitFor();
  const nativeMenu = (el) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.equal(await page.locator('.home').evaluate(nativeMenu), false, 'desktop WebView menu stays suppressed');
  await page.evaluate(async () => {
    const { ws, Project } = await import('/src/lib/workspace.svelte.ts');
    const { devices: link } = await import('/src/lib/devices.svelte.ts');
    window.vmCalls = [];
    window.runtime = { android: true, system: false, bundled: false, image: 'absent', version: '1.10.0' };
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd, args) => {
        if (cmd.endsWith('|register_listener')) window.androidBack = args.handler.onmessage;
        if (cmd === 'runtimes') return { ...window.runtime };
        if (['vm_start', 'vm_remove', 'vm_stop'].includes(cmd)) {
          window.vmCalls.push(cmd);
          Object.assign(window.runtime, cmd === 'vm_start'
            ? { image: 'partial', status: 'npm', starting: true, total: 122, done: 61, diskBytes: 150 * 1048576 }
            : { image: cmd === 'vm_remove' ? 'absent' : window.runtime.image, starting: false, bundled: false, status: '' });
        }
        return [];
      },
    };
    ws.runtimes = { ...window.runtime };
    ws.local = false;
    ws.error = '';
    const key = 'b'.repeat(64);
    const state = (remote = 2, via = 'LAN') =>
      link.event({
        kind: 'state',
        key: 'a'.repeat(64),
        settings: { name: 'Телефон', enabled: true, mesh: false },
        devices:
          remote < 0
            ? []
            : [
                {
                  name: 'Рабочий компьютер',
                  key,
                  remote,
                  access: 2,
                  library: true,
                  folders: true,
                  projectSync: true,
                  via,
                  ms: 14,
                },
              ],
        pending: [],
        addresses: [],
        peers: 0,
      });
    const list = [
      {
        id: 'one',
        name: 'studio',
        chats: [
          { id: 'a', title: 'Проверить работу поиска' },
          ...Array.from({ length: 240 }, (_, i) => ({
            file: `file-${i}`,
            title: `Сохранённый разговор ${i}`,
          })),
        ],
      },
      {
        id: 'two',
        name: 'mobile',
        chats: [{ id: 'b', title: 'Жесты и клавиатура на телефоне', indicator: 'running' }],
      },
      { id: 'three', name: 'api', chats: [{ id: 'c', title: 'Проверить API', indicator: 'waiting' }] },
      { id: 'four', name: 'docs', chats: [{ id: 'd', title: 'Текст для релиза', indicator: 'done' }] },
    ];
    const model = {
      provider: 'Test',
      name: 'GPT-5.3 Codex',
      id: 'm',
      contextWindow: 128000,
      reasoning: true,
    };
    const view = (rows = []) =>
      link.event({
        kind: 'message',
        key,
        access: 2,
        body: {
          kind: 'view',
          cursor: link.cursor,
          seq: link.sequence + 1,
          chat: link.chatId,
          attachments: true,
          list,
          view: link.chatId
            ? {
                ready: true,
                name: 'Проверить работу поиска',
                phase: '',
                running: false,
                connecting: false,
                rows,
                commands: [{ name: 'compact', source: 'extension' }],
                models: [model],
                model,
                dialogs: [],
                queued: [],
                streaming: [],
                level: 'high',
                levels: ['low', 'high'],
                stats: {},
                historyActions: true,
              }
            : undefined,
        },
      });
    link.command = async (op, args) => {
      if (op === 'offer') {
        window.offer = args;
        window.transfer = { kind: 'transfer', id: (args.code ? 'd' : 'c').repeat(64), key, name: 'other', project: args.path, profile: args.profile,
          size: 2048, offset: 1024, status: 'Отправка · LAN', receive: false, history: args.history, sync: !!args.code };
        link.event(window.transfer);
        return window.transfer.id;
      }
      const packet = args?.body;
      if (op === 'send' && packet?.kind === 'command') window.request = packet;
    };
    function ack(chat) {
      link.event({ kind: 'message', key, access: 2, body: { kind: 'ack', id: window.request.id, chat } });
    }
    function local() {
      ws.local = true;
      const p = new Project(ws, '/work/projects/mobile');
      const chat = p.add();
      Object.assign(chat, { ready: true, models: [model], model, levels: ['low', 'high'], level: 'high' });
      ws.active = p.selected = chat;
      ws.projects = [p];
      ws.recent = [p.cwd];
    }
    Object.assign(window, { link, state, view, ack, local, ws });
    state(-1);
  });
  await snap('welcome');
  await page.evaluate(() => state());
  await page.locator('.home .route').waitFor();
  await button('Открыть меню').tap();
  await button('Закрыть меню').waitFor();
  await page.waitForFunction(() => document.querySelector('.sidebar').getBoundingClientRect().left === 0);
  await pull('.sidebar', -20, 0);
  assert.ok(await button('Закрыть меню').isVisible(), 'short pull must cancel');
  await pull('.sidebar', -165, 0);
  await page.locator('.sidebar').waitFor({ state: 'detached' });
  await page.locator('header .status').click();
  await button('Сеть').tap();
  await page.getByRole('dialog').getByRole('button', { name: 'Локальный Pi' }).tap();
  await button('Установить и запустить').waitFor();
  await snap('pi-install');
  // No Link process or tick timer: local progress must continue independently.
  await page.evaluate(() => (link.state = undefined));
  await button('Установить и запустить').tap();
  const progress = page.getByRole('progressbar', { name: 'Установка Pi' });
  await progress.waitFor();
  assert.equal(await progress.getAttribute('value'), '50');
  assert.equal(await page.getByText('Запускаем Axiom Link…').count(), 0);
  await page.evaluate(() => (runtime.done = 0));
  await page.getByText(/после распаковки первого пакета/).waitFor();
  await page.evaluate(() => (runtime.done = 92));
  await page.waitForFunction(() => document.querySelector('.vm progress')?.value === 75);
  await snap('pi-progress');
  await page.evaluate(() => Object.assign(runtime, { starting: false, status: 'npm: нет сети' }));
  await page.getByText('npm: нет сети', { exact: true }).waitFor();
  await snap('pi-error');
  await button('Переустановить').tap();
  await button('Отмена').tap();
  assert.deepEqual(await page.evaluate(() => vmCalls), ['vm_start']);
  await button('Переустановить').tap();
  await button('Да, переустановить').tap();
  await progress.waitFor();
  await button('Прервать установку').tap();
  await button('Продолжить установку').tap();
  await page.evaluate(() => Object.assign(runtime, { starting: false, status: 'ready', image: 'installed', bundled: true }));
  await button('Остановить Linux').waitFor();
  await snap('pi-ready');
  await page.evaluate(() => {
    const ipc = window.__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    window.sent = [];
    window.fixturePackages = [];
    window.fixtureModels = [];
    ipc.invoke = async (cmd, args) => {
      if (cmd === 'discover') return Array.from({ length: 2000 }, (_, i) => `catalog-model-${i}`);
      if (cmd === 'save_provider') {
        fixtureModels.push(...args.provider.models.map((m) => ({ ...m, provider: 'axiom-direct' })));
        return 'axiom-direct';
      }
      if (cmd === 'packages') return fixturePackages;
      if (cmd === 'parse_package') return 'npm:' + args.input;
      if (cmd === 'change_package') {
        const { action, source } = args;
        if (action === 'install') await new Promise((resolve) => (window.finishInstall = resolve));
        window.fixturePackages = action === 'remove' ? [] : [{ source, normalized: source }];
        return fixturePackages;
      }
      if (cmd === 'proxy_control') {
        if (args.action.op === 'addProvider') {
          await new Promise((resolve) => (window.finishSave = resolve));
          window.fixtureModels = args.action.models.map((id) => ({ id, name: id, provider: 'axiom-cliproxy', contextWindow: 128000 }));
        }
        return { running: true, port: 4321, available: fixtureModels.filter((m) => m.provider === 'axiom-cliproxy').map((m) => m.id) };
      }
      if (cmd === 'vm_projects') return ['/work/projects/slow'];
      if (cmd === 'list_sessions') return [{ file: 'before.jsonl', title: 'История до запуска', modified: Date.now(), revision: '1' }];
      if (cmd === 'start_pi') window.channel = args.events;
      if (cmd === 'send_pi') {
        const { type, id } = args.record;
        sent.push(type);
        if (type.startsWith('refresh_')) window.channel.onmessage({ type: 'extension_ui_request', method: 'setStatus', statusKey: `axiom-${type.slice(8)}-v1`, statusText: 'ok' });
        const data = { get_messages: { messages: [] }, get_available_models: { models: fixtureModels }, refresh_proxy: { disposition: 'handled' },
          refresh_providers: { disposition: 'handled' }, get_available_thinking_levels: { levels: [] },
          get_commands: { commands: ['axiom-proxy-v1', 'axiom-providers-v1'].map((name) => ({ name, source: 'extension' })) } }[type] ?? {};
        const channel = window.channel;
        const reply = () => channel.onmessage({ type: 'response', success: true, id, command: type, data });
        if (type === 'get_state') window.release = reply;
        else reply();
        return;
      }
      return invoke(cmd, args);
    };
  });
  await page.locator('.vm .primary').tap();
  if (await page.locator('.project-name').count()) {
    await page.locator('.project-name input').fill('slow');
    await button('Создать или открыть').tap();
  } else await page.locator('.home .route').tap();
  await page.waitForFunction(() => window.release);
  await button('Открыть меню').tap();
  await page.locator('.sidebar .tree').getByText('История до запуска').waitFor();
  await button('Закрыть меню').tap();
  await page.locator('.sidebar').waitFor({ state: 'detached' });
  await page.locator('header [aria-label="Новый чат"]').tap();
  assert.equal(await page.evaluate(() => ws.project.chats.length), 1, 'reuse the empty starting chat');
  const editor = page.locator('#prompt');
  await editor.fill('Черновик при запуске');
  assert.equal(await editor.evaluate(nativeMenu), true);
  assert.ok(await button('Отправить').isDisabled());
  assert.deepEqual(await page.evaluate(() => sent), ['get_state']);
  await snap('local-start');
  await button('Отменить запуск Pi').tap();
  await button('Переподключиться').waitFor();
  await page.evaluate(() => { release(); window.release = null; });
  await button('Переподключиться').tap();
  await page.waitForFunction(() => window.release);
  await page.evaluate(() => release());
  await page.waitForFunction(() => ws.ready);
  assert.equal(await editor.inputValue(), 'Черновик при запуске');
  assert.equal(await page.evaluate(() => sent.filter((v) => v === 'get_state').length), 2);
  await page.setViewportSize({ width: 320, height: 620 });
  await button('Открыть меню').tap();
  await button('Расширения').tap();
  await page.getByLabel('Источник пакета').fill('demo');
  await button('Установить').tap();
  await page.waitForFunction(() => window.finishInstall);
  await snap('package-loading');
  await back();
  await page.locator('dialog').waitFor({ state: 'detached' });
  await page.evaluate(() => finishInstall());
  await page.waitForFunction(() => ws.packagesChanged && !ws.packageTask);
  await button('Открыть меню').tap();
  await button('Расширения').tap();
  await button('Применить в чатах').waitFor();
  await page.locator('.package').getByText('npm:demo').waitFor();
  await snap('packages');
  await page.locator('.package [aria-label="Обновить"]').tap();
  await page.getByText('Пакет обновлён').waitFor();
  await page.locator('.package [aria-label="Удалить"]').tap();
  await page.getByText('Пакет удалён').waitFor();
  await button('Провайдеры').tap();
  await page.locator('.proxy .header').tap();
  await page.locator('.proxy summary').filter({ hasText: 'Добавить OpenAI' }).tap();
  await page.getByLabel('Название провайдера').fill('demo');
  await page.getByLabel('Адрес API').fill('https://example.test/v1');
  await page.getByLabel('Ключ API').fill('test');
  await page.getByLabel('ID моделей через запятую').fill('new-test-model');
  await snap('proxy');
  await button('Сохранить подключение').tap();
  await page.waitForFunction(() => window.finishSave);
  await button('Общие').tap();
  await button('Закрыть настройки').tap();
  assert.equal(await editor.inputValue(), 'Черновик при запуске');
  await page.evaluate(() => finishSave());
  await page.waitForFunction(() => ws.models.some((m) => m.id === 'new-test-model'));
  assert.equal(await page.evaluate(() => sent.filter((s) => s === 'refresh_proxy').length), 1);
  assert.equal(await page.evaluate(() => sent.filter((s) => s === 'get_state').length), 2);
  await button('Выбрать модель').tap();
  await page.getByText('new-test-model', { exact: true }).waitFor();
  await page.locator('dialog').getByRole('button', { name: 'Провайдеры', exact: true }).tap();
  await page.evaluate(() => (ws.active.running = true));
  await button('Добавить провайдера').tap();
  await page.getByLabel('Base URL').fill('https://api.example.test/v1');
  await button('Получить модели').tap();
  const lines = page.locator('.model-list .model-line');
  await lines.first().waitFor();
  assert.equal(await lines.count(), 60, 'do not mount the entire catalog in the mobile editor');
  await snap('provider-catalog');
  await page.getByLabel('ID модели', { exact: true }).fill('catalog-model-1999');
  assert.equal(await lines.count(), 1);
  await lines.locator('input').check();
  await button('Сохранить').tap();
  await button('Добавить провайдера').waitFor();
  assert.equal(await page.evaluate(() => sent.includes('refresh_providers')), false, 'do not refresh an active turn');
  await button('Закрыть настройки').tap();
  await page.evaluate(() => (ws.active.running = false));
  await page.waitForFunction(() => ws.models.some((m) => m.id === 'catalog-model-1999') && !ws.busy);
  assert.equal(await editor.inputValue(), 'Черновик при запуске');
  assert.deepEqual(await page.evaluate(() => sent.filter((s) => s.startsWith('refresh_'))), ['refresh_proxy', 'refresh_providers']);
  assert.equal(await page.evaluate(() => sent.filter((s) => s === 'get_state').length), 2);
  assert.equal(await page.evaluate(() => sent.filter((s) => s === 'get_messages').length), 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await editor.fill('');
  await page.locator('header .status').click();
  await button('Остановить Linux').tap();
  await button('Запустить Linux и Pi').waitFor();
  await button('Удалить').tap();
  await button('Да, удалить образ').tap();
  await button('Установить и запустить').waitFor();
  assert.deepEqual(await page.evaluate(() => vmCalls), ['vm_start', 'vm_remove', 'vm_start', 'vm_stop', 'vm_start', 'vm_stop', 'vm_remove']);
  await page.evaluate(() => state());
  await button('Связь').tap();
  await page.waitForFunction(() => !document.querySelector('.device-body').getAnimations().length);
  await snap('devices');
  await pull('dialog .pull', 0, 205);
  await page.locator('dialog').waitFor({ state: 'detached' });
  await page.locator('.home .route').click();
  await page.waitForFunction(() => link.selected !== '');
  await page.evaluate(() => view());
  await page.waitForFunction(() => link.list.length || link.problem);
  assert.equal(await page.evaluate(() => link.problem), '');
  await page.locator('.directory').waitFor();
  await snap('browse');
  await button('Поиск чатов').click();
  const search = page.getByRole('textbox', { name: 'Поиск чатов' });
  await search.fill('разговор 239');
  assert.equal(await page.locator('.peer-chat').count(), 1);
  await snap('search');
  await back();
  await search.waitFor({ state: 'detached' });
  await back();
  await page.locator('.sidebar').waitFor({ state: 'detached' });
  const resume = async () => {
    await page.locator('.entry').filter({ hasText: 'работу поиска' }).click();
    await page.waitForFunction(() => link.selecting);
    await page.evaluate(() => ack('a'));
    await page.waitForFunction(() => link.chatId === 'a');
    await page.evaluate(() =>
      view([
        { kind: 'user', text: 'Как работает поиск?', timestamp: 123 },
        {
          kind: 'assistant',
          text: 'Поиск проверяет названия проектов и чатов.\n\n```ts\nconst matches = items.filter(item => item.title.includes(query));\n```',
        },
      ]),
    );
    await button('Скопировать код').waitFor();
    // Visibility alone doesn't mean the thread has finished sliding into place.
    await page.waitForFunction(() => !document.querySelector('.thread').getAnimations().length);
  };
  await resume();
  const prompt = page.locator('#prompt');
  await snap('chat');
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (s) => (window.copied = s) } }),
  );
  await button('Скопировать код').tap();
  await page.waitForFunction(() => window.copied !== undefined);
  assert.equal(
    await page.evaluate(() => window.copied),
    'const matches = items.filter(item => item.title.includes(query));\n',
  );
  await button('Перенос строк').tap();
  await page.locator('.snippet.wrapped').waitFor();
  assert.ok(await page.locator('.snippet pre').evaluate((n) => n.scrollWidth <= n.clientWidth));
  await button('Выбрать модель').tap();
  await page.getByLabel('Поиск модели').fill('нет совпадений');
  await button('Очистить поиск').tap();
  await button('Закрыть').tap();
  await page.locator('dialog').waitFor({ state: 'detached' });
  await prompt.fill('/compact не стирать');
  assert.ok(await button('Команды Pi').isDisabled());
  await prompt.fill('Черновик');
  await page.evaluate(() => {
    link.chat.running = true;
  });
  await button('Уточнить задачу').tap();
  await button('Отправить в очередь').waitFor();
  for (const [width, height] of [
    [320, 620],
    [320, 280],
    [844, 225],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(
      (h) => Math.round(document.querySelector('.shell').getBoundingClientRect().height) === h,
      height,
    );
    await snap(`running-${width}-${height}`);
    const send = await bounds('.send');
    assert.ok(send.y >= 0 && send.y + send.height <= height && send.x + send.width <= width);
  }
  await back();
  await page.locator('.directory').waitFor();
  assert.match(await page.locator('.entry').first().innerText(), /Последний/);
  await resume();
  assert.equal(await prompt.inputValue(), 'Черновик');
  await page.evaluate(() => state(0, ''));
  assert.ok(await button('Отправить').isDisabled());
  await page.evaluate(() => {
    state();
    view();
  });
  assert.equal(await prompt.inputValue(), 'Черновик');
  await button('К чатам устройства').tap();
  await page.locator('.entry').first().tap();
  await page.waitForFunction(() => link.selecting);
  await back();
  await page.evaluate(() => ack('a'));
  assert.equal(await page.evaluate(() => link.chatId), '', 'a late ACK should not reopen a chat');
  await back();
  await page.locator('.home:not(.browse)').waitFor();
  await page.evaluate(() => local());
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await snap('empty');
  await button('Разобрать проект').tap();
  assert.match(await prompt.inputValue(), /структуру/);
  assert.ok(await prompt.evaluate((el) => document.activeElement === el));
  assert.equal(await page.locator('.suggestions').count(), 0);
  await button('Открыть меню').tap();
  await page.evaluate(() => {
    const other = new ws.project.constructor(ws, '/work/projects/other');
    other.add().ready = true;
    ws.projects = [...ws.projects, other];
    ws.recent = [...ws.recent, other.cwd];
    state(2, 'Mesh');
  });
  await page.setViewportSize({ width: 320, height: 620 });
  await button('Действия проекта: other').tap();
  await snap('project-actions');
  await page.locator('.project-actions .option').filter({ hasText: 'Передать проект' }).tap();
  assert.ok(await page.locator('.project-actions .peer').isDisabled());
  await page.evaluate(() => state());
  await page.locator('.project-actions .peer').tap();
  await back();
  await page.locator('.project-actions .peer').tap();
  await page.getByLabel('Добавить историю Pi').check();
  await snap('project-send');
  await button('Отправить копию').tap();
  await page.locator('.transfer').getByText('50%').waitFor();
  assert.equal(await page.evaluate(() => offer.path), '/work/projects/other');
  assert.equal(await page.evaluate(() => ws.cwd), '/work/projects/mobile');
  await page.evaluate(() => link.event({ ...transfer, offset: 2048, status: 'Готово' }));
  await page.locator('.project-actions .option').filter({ hasText: 'Синхронизировать' }).tap();
  await page.locator('.project-actions .peer').tap();
  await button('Отправить изменения').tap();
  assert.equal(await page.evaluate(() => offer.code), 'c'.repeat(64));
  assert.equal(await page.evaluate(() => offer.history), false);
  await snap('project-sync');
  await page.evaluate(() => link.event({ ...transfer, offset: 2048, failed: true, stale: true, status: 'Копия недоступна. Передайте проект заново' }));
  await page.locator('.transfer.failed').getByText('Копия недоступна. Передайте проект заново').waitFor();
  await page.locator('.project-actions .option').filter({ hasText: 'Синхронизировать' }).tap();
  assert.ok(await page.locator('.project-actions .peer').isDisabled());
  await button('Передать копию').waitFor();
  await back();
  await back();
  await page.setViewportSize({ width: 390, height: 844 });
  await button('Переключить тему').tap();
  await button('Закрыть меню').tap();
  await snap('light');
  assert.equal(await page.locator('.summit').evaluate((e) => e.getAnimations({ subtree: true }).length), 0);
  assert.deepEqual(errors, []);
  console.log(
    'OK · touch drawer, sheets, Back, remote resume, clipboard, 320px, IME, landscape, reduced motion',
  );
} finally {
  await browser?.close();
  await server.close();
}
