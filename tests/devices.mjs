// Two isolated production WebViews, two real Axiom Link workers, real Pi RPC,
// and a local-only fixture model. Never touch the installed user profile.
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
  copyFileSync,
  utimesSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const exe = resolve('src-tauri/target/release/axiom2.exe');
if (!existsSync(join(exe, '../pi/pi.exe'))) throw Error('Build pnpm installer first');
const base = mkdtempSync(resolve('.tmp/device-test-'));
const project = join(base, 'demo-project');
mkdirSync(project);
writeFileSync(join(project, 'readme.txt'), 'Проект с историей');
writeFileSync(join(project, '.env'), 'do-not-copy');
// Nothing on the host will select these projects. The target is beyond both
// the old 30-project limit and the first 250-session local page.
const other = Array.from({ length: 32 }, (_, i) => join(base, 'cold-' + i));
for (const cwd of other) mkdirSync(cwd);
const cold = other.at(-1);
const unlisted = join(base, 'not-in-recent');
mkdirSync(unlisted);
const coldDir = join(base, 'host/data/pi/agent/sessions', `--${cold.replace(/[/\\:]/g, '-')}--`);
mkdirSync(coldDir, { recursive: true });
const coldTitle = 'Давний разговор 683';
const message = (i) => (i === 201 ? '🚀'.repeat(35000) + ' большой ответ 921' : `История ${i} · 829`);
for (let i = 0; i < 265; i++) {
  const id = crypto.randomUUID();
  const file = join(coldDir, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  const timestamp = new Date().toISOString();
  const records = [{ type: 'session', id, version: 3, timestamp, cwd: cold }];
  if (!i) {
    for (let j = 0; j < 202; j++)
      records.push({
        type: 'message',
        id: String(j + 1),
        parentId: j ? String(j) : null,
        timestamp,
        message: { role: 'user', content: message(j), timestamp: Date.now() },
      });
  }
  // Pi normally drops this prefix from get_messages after compaction. Check
  // the actual RPC branch (including a hidden sibling), not just an array mock.
  if (!i) {
    records.push({
      type: 'message',
      id: 'sibling',
      parentId: '4',
      timestamp,
      message: { role: 'user', content: 'FORBIDDEN-OTHER-BRANCH', timestamp: Date.now() },
    });
    records.push({
      type: 'compaction',
      id: 'compact',
      parentId: '202',
      firstKeptEntryId: '171',
      tokensBefore: 22000,
      summary: 'Сводка старой истории 468',
      timestamp,
    });
  }
  records.push({
    type: 'session_info',
    name: i ? `Сохранённый разговор ${i}` : coldTitle,
    id: 'title',
    parentId: i ? null : 'compact',
    timestamp,
  });
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  if (!i) utimesSync(file, 1600000000, 1600000000);
}
writeFileSync(
  join(coldDir, 'foreign.jsonl'),
  JSON.stringify({ type: 'session', id: 'foreign', cwd: project }) +
    '\n' +
    JSON.stringify({ type: 'session_info', name: 'Не тот проект' }) +
    '\n',
);
const clientExe = join(base, 'client', 'axiom2.exe');
mkdirSync(join(base, 'client'));
for (const name of ['axiom2.exe', 'axiom-link.exe'])
  copyFileSync(join(exe, '..', name), join(clientExe, '..', name));
const model = 'peer-fixture';
let turns = 0;
let remotePrompt = '';
const revisions = [];
const attachment = 'BEGIN-ATTACH-314' + 'x'.repeat(125000) + 'END-ATTACH-926';
const server = createServer(async (req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end();
  let body = '';
  for await (const data of req) body += data;
  const messages = JSON.parse(body).messages;
  const prompt = JSON.stringify(messages.findLast((m) => m.role === 'user'));
  if (prompt.includes('с телефона')) remotePrompt = prompt;
  turns++;
  if (prompt.includes('Правка с телефона')) {
    revisions.push(messages);
    if (revisions.length === 1)
      return res
        .writeHead(400, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'mobile-failure-278' } }));
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const chunk = (delta, finish_reason = null) =>
    res.write(
      `data: ${JSON.stringify({ id: 'run' + turns, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  chunk({ role: 'assistant' });
  chunk({ content: 'Поток проверен. ' });
  await delay(900);
  chunk({ content: prompt.includes('с телефона') ? 'Ответ клиенту 721' : 'Локальный ответ 517' });
  chunk({}, 'stop');
  res.end('data: [DONE]\n\n');
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const apps = [],
  browsers = [],
  pages = [],
  issues = [];
const button = (page, name) => page.getByRole('button', { name, exact: true });
async function open(which) {
  const root = join(base, which),
    data = join(root, 'data'),
    profile = join(data, 'pi/agent');
  mkdirSync(profile, { recursive: true });
  if (which === 'host') {
    const providers = {
      fixture: {
        api: 'openai-completions',
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        apiKey: 'local-only-test',
        models: [
          {
            id: model,
            name: model,
            reasoning: false,
            input: ['text', 'image'],
            contextWindow: 128000,
            maxTokens: 4000,
          },
        ],
      },
    };
    writeFileSync(join(profile, 'models.json'), JSON.stringify({ providers }));
    writeFileSync(
      join(profile, 'settings.json'),
      JSON.stringify({ defaultProvider: 'fixture', defaultModel: model }),
    );
  }
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  reservation.close();
  const client = which === 'client';
  const app = spawn(client ? clientExe : exe, [], {
    cwd: root,
    env: {
      ...process.env,
      ...(client ? { PATH: join(process.env.SystemRoot, 'System32') } : {}),
      PI_OFFLINE: '1',
      AXIOM2_DATA_DIR: data,
      PI_CODING_AGENT_DIR: join(root, 'terminal'),
      WEBVIEW2_USER_DATA_FOLDER: join(root, 'wv2'),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
    },
    stdio: 'ignore',
  });
  apps.push(app);
  let browser;
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100 && !browser; i++) {
    if (app.exitCode != null) throw Error('Exited ' + app.exitCode);
    try {
      if ((await fetch(url + '/json/version')).ok)
        browser = await chromium.connectOverCDP(url, { timeout: 2500 });
    } catch {
      await delay(150);
    }
  }
  assert.ok(browser);
  browsers.push(browser);
  const ctx = browser.contexts()[0];
  const p = ctx.pages()[0] || (await ctx.waitForEvent('page'));
  pages.push(p);
  p.setDefaultTimeout(15500);
  p.on('pageerror', (e) => issues.push(e.message));
  p.on('console', (m) => {
    if (m.type() === 'error') console.log(which, m.text().slice(0, 200));
  });
  await p.getByText(client ? 'Где запустить Pi?' : 'С чего начнём?', { exact: true }).waitFor();
  if (client) {
    const info = await p.evaluate(() => window.__TAURI_INTERNALS__.invoke('runtimes'));
    assert.equal(info.system, false);
    assert.equal(info.bundled, false);
    assert.equal(await button(p, 'Терминал').count(), 0);
  }
  await p.evaluate(
    ({ project, other, which }) => {
      localStorage.setItem('runtime', 'bundled');
      if (which === 'host') localStorage.setItem('recent:axiom', JSON.stringify([project, ...other]));
      else localStorage.setItem('local-pi', 'false');
    },
    { project, other, which },
  );
  await p.reload();
  await p.locator('.sidebar').waitFor();
  return p;
}
async function enable(p, name) {
  await p.locator('.sidebar button[title="Устройства"]').click();
  await p.getByLabel('Имя устройства').fill(name);
  await p.getByText('Связь с устройствами по LAN').click();
  await button(p, 'Применить').click();
  await button(p, 'Мой QR-код').waitFor();
}
async function observe(p) {
  await p.evaluate(() => {
    window.started = [];
    window.requested = [];
    // Tauri's invoke is non-writable. Observe only the two IPC requests via
    // WebView2 fetch without replacing Tauri or mocking a single response.
    const fetch = window.fetch.bind(window);
    window.fetch = (url, init) => {
      const command = String(url).split('/').at(-1);
      if (command === 'start_pi' || command === 'link_command') {
        const args = JSON.parse(init.body);
        if (command === 'start_pi') window.started.push(args.cwd);
        if (args.request?.body?.get) window.requested.push(args.request.body.get);
      }
      return fetch(url, init);
    };
    window.cached = async (corrupt = false) => {
      const db = await new Promise((ok, fail) => {
        const r = indexedDB.open('axiom-device-cache');
        r.onsuccess = () => ok(r.result);
        r.onerror = () => fail(r.error);
      });
      const tx = db.transaction('history', corrupt ? 'readwrite' : 'readonly');
      const store = tx.objectStore('history');
      const req = store.getAll();
      let hash;
      if (corrupt)
        req.onsuccess = () => {
          const entry = req.result.find((v) => v.data.includes('большой ответ 921'));
          if (entry) {
            hash = entry.key.split(':').at(-1);
            store.put({ ...entry, data: 'повреждено' });
          }
        };
      await new Promise((ok, fail) => {
        tx.oncomplete = ok;
        tx.onabort = fail;
      });
      db.close();
      return corrupt ? hash : req.result.map((e) => e.key.split(':').at(-1));
    };
  });
}
try {
  const a = await open('host'),
    b = await open('client');
  await button(a, 'demo-project').click();
  await a.getByText('Pi подключён', { exact: true }).waitFor();
  await a.locator('#prompt').fill('Локальный запрос');
  await button(a, 'Отправить').click();
  await a.getByText('Локальный ответ 517', { exact: false }).first().waitFor();
  await a.locator('#prompt').fill('Локальный черновик');
  await observe(a);
  await observe(b);
  await enable(a, 'Рабочий ПК');
  await enable(b, 'Телефон');
  await button(a, 'Мой QR-код').click();
  const qr = await a.locator('img.qr').getAttribute('src');
  assert.ok(qr.startsWith('data:image/'));
  await b.locator('dialog input[type=file]').setInputFiles({
    name: 'qr.gif',
    mimeType: 'image/gif',
    buffer: Buffer.from(qr.split(',')[1], 'base64'),
  });
  await button(b, 'Связать').click();
  await button(a, 'Подтвердить').waitFor();
  assert.equal(await button(b, 'Открыть чаты').count(), 0);
  await button(a, 'Подтвердить').click();
  await b.getByText('Рабочий ПК', { exact: true }).first().waitFor();
  const access = a.getByLabel('Доступ этого устройства ко мне');
  assert.equal(await access.inputValue(), '2');
  assert.equal(await b.getByLabel('Доступ этого устройства ко мне').inputValue(), '2');
  await button(b, 'Открыть чаты').click();
  await b.getByText('cold-31', { exact: true }).waitFor();
  await button(b, 'Добавить проект на устройстве').waitFor();
  assert.deepEqual(await a.evaluate(() => window.started), []);
  await access.selectOption('1');
  await button(b, 'Добавить проект на устройстве').waitFor({ state: 'detached' });
  await b.evaluate(() => {
    window.requested = [];
  });
  await b.locator('.peer-chat').first().click();
  await b.getByText('Локальный ответ 517', { exact: false }).first().waitFor();
  assert.equal(await b.locator('#prompt').count(), 0);
  assert.equal(await button(b, 'Изменить сообщение').count(), 0);
  assert.equal(await b.getByText('cold-31', { exact: true }).count(), 0);
  assert.deepEqual(await b.evaluate(() => window.requested), []);
  await access.selectOption('2');
  await button(a, 'Разрешить управление').click();
  await button(a, 'Закрыть').click();
  await b.locator('#prompt').fill('Запрос с телефона');
  const cdp = await b.context().newCDPSession(b);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  const chooser = b.waitForEvent('filechooser');
  await button(b, 'Прикрепить файлы').click();
  await (
    await chooser
  ).setFiles([
    { name: 'задача.txt', mimeType: 'text/plain', buffer: Buffer.from(attachment) },
    {
      name: 'test.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    },
  ]);
  await button(b, 'Убрать задача.txt').waitFor();
  await button(b, 'Убрать test.png').waitFor();
  await b.screenshot({ path: resolve('.tmp/device-attachments.png') });
  await button(b, 'Отправить').click();
  await a.getByText('Ответ клиенту 721', { exact: false }).first().waitFor();
  await b.getByText('Ответ клиенту 721', { exact: false }).first().waitFor();
  assert.equal(await a.locator('#prompt').inputValue(), 'Локальный черновик');
  assert.equal(turns, 2);
  assert.ok(remotePrompt.includes(attachment), 'Text not received in full');
  assert.ok(remotePrompt.includes('data:image/png;base64,'), 'PNG not received: ' + remotePrompt.slice(-180));
  assert.ok(!remotePrompt.includes('Локальный черновик'));
  await b.locator('.history').getByText('[Вложения на устройстве]', { exact: false }).first().waitFor();
  assert.ok(!(await b.locator('.history').innerText()).includes('BEGIN-ATTACH'));
  await delay(500);
  await b.screenshot({ path: resolve('.tmp/device-phone.png') });
  assert.equal(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  // The phone only has a redacted preview. The host must reattach both files,
  // and a manual retry must not replay the user prompt or the old answer.
  await b.locator('#prompt').fill('Отдельный черновик клиента');
  await button(b, 'Изменить сообщение').last().click();
  const editor = b.locator('.history textarea');
  assert.equal(await editor.inputValue(), 'Запрос с телефона');
  await editor.fill('Правка с телефона');
  await b.locator('.revision button.primary').click();
  await button(b, 'Продолжить').click();
  await b.locator('.history').getByText('Ответ клиенту 721', { exact: false }).first().waitFor();
  assert.equal(revisions.length, 2);
  assert.deepEqual(revisions[1], revisions[0]);
  assert.equal(revisions[0].filter((m) => m.role === 'user').length, 2);
  assert.doesNotMatch(
    JSON.stringify(revisions[0]),
    /Запрос с телефона|Ответ клиенту 721|черновик|mobile-failure/,
  );
  assert.ok(remotePrompt.includes(attachment) && remotePrompt.includes('data:image/png;base64,'));
  assert.ok(!(await b.locator('.history').innerText()).includes('BEGIN-ATTACH'));
  assert.equal(await a.locator('#prompt').inputValue(), 'Локальный черновик');
  assert.equal(await b.locator('#prompt').inputValue(), 'Отдельный черновик клиента');
  await b.locator('#prompt').fill('');
  const menu = () => button(b, 'Открыть меню').click();
  const coldChat = () => b.locator('.peer-chat').filter({ hasText: coldTitle });
  const currentChat = () => b.locator('.peer-chat').filter({ hasText: 'Локальный запрос' });
  await menu();
  await b.getByText('cold-31', { exact: true }).waitFor();
  await b.locator('.peer-project').filter({ hasText: 'cold-31' }).getByText('265', { exact: true }).waitFor();
  assert.deepEqual(await a.evaluate(() => window.started), []);
  await button(b, 'Поиск чатов').click();
  await b.getByLabel('Поиск чатов', { exact: true }).fill('давний разговор');
  const previousBlocks = new Set(await b.evaluate(() => window.cached()));
  await coldChat().click();
  const last = b.locator('.history .user').filter({ hasText: 'большой ответ 921' });
  await last.waitFor();
  assert.equal((await last.innerText()).trim(), message(201));
  assert.deepEqual(await a.evaluate(() => window.started), [cold]);
  assert.equal(await a.locator('#prompt').inputValue(), 'Локальный черновик');
  const oldest = b.locator('.history .user').filter({ hasText: message(0) });
  assert.equal(await oldest.count(), 0);
  // The summary is an extra timeline item between the prefix and kept tail.
  await b.getByText('Сводка старой истории 468', { exact: false }).first().waitFor();
  assert.equal(await b.locator('.history .user').count(), 42);
  await button(b, 'Загрузить предыдущие сообщения').waitFor();
  const cachedHistory = async () =>
    (await b.evaluate(() => window.cached())).filter((h) => !previousBlocks.has(h));
  assert.ok((await cachedHistory()).length < 8);
  for (let i = 0; i < 2; i++) {
    const first = b.locator('.history .user').filter({ hasText: message(160 - i * 80) });
    const before = await first.evaluate((node) => {
      node.closest('.history').scrollTop = 0;
      return node.getBoundingClientRect().y;
    });
    // Scrolling to the top, without a click, fetches an older pair of pages.
    await b
      .locator('.history .user')
      .filter({ hasText: message(80 - i * 80) })
      .waitFor();
    await b.locator('.history .previous:disabled').waitFor({ state: 'detached' });
    assert.ok(Math.abs((await first.boundingBox()).y - before) < 4, 'history scroll anchor');
  }
  await oldest.waitFor();
  assert.equal(await b.locator('.history .user').count(), 202);
  assert.ok(!(await b.locator('.history').innerText()).includes('FORBIDDEN-OTHER-BRANCH'));
  assert.equal(await b.locator('.history .previous').count(), 0);
  const hashes = await cachedHistory();
  assert.ok(hashes.length >= 6);

  // Restart only the host's network, not the WebViews or Pi. Keep the
  // mobile editor, verified pages and scroll anchor through a real outage.
  const draft = 'Черновик во время переподключения';
  await b.locator('#prompt').fill(draft);
  const position = await b.locator('.history').evaluate((node) => {
    window.thread = node;
    window.editor = document.querySelector('#prompt');
    node.scrollTop = 1140;
    return node.scrollTop;
  });
  await a.locator('button[title="Устройства"]').click();
  const lan = a.getByText('Связь с устройствами по LAN');
  await lan.click();
  await button(a, 'Применить').click();
  await b
    .locator('header .notice')
    .getByText(/Восстанавливаем связь|Нет связи/)
    .waitFor({ timeout: 26000 });
  assert.ok(await button(b, 'Отправить').isDisabled());
  assert.equal(await b.locator('#prompt').inputValue(), draft);
  assert.equal(await b.locator('.history .user').count(), 202);
  await lan.click();
  await button(a, 'Применить').click();
  await button(a, 'Закрыть').click();
  await b.locator('.send:enabled').waitFor({ timeout: 26000 });
  assert.ok(await b.evaluate(() => window.thread.isConnected && window.editor.isConnected));
  assert.ok(Math.abs((await b.locator('.history').evaluate((node) => node.scrollTop)) - position) < 4);
  assert.equal(await b.locator('.history .user').count(), 202);
  assert.equal(await b.locator('#prompt').inputValue(), draft);
  await b.locator('#prompt').fill('');
  assert.equal(turns, 4);

  const switchChat = async (row, text) => {
    await menu();
    if (!(await row().count())) {
      await b
        .locator('.peer-project .folder')
        .filter({ hasText: row === coldChat ? 'cold-31' : 'demo-project' })
        .click();
    }
    await row().click();
    await b.locator('.history').getByText(text, { exact: false }).first().waitFor();
  };
  await switchChat(currentChat, 'Ответ клиенту 721');
  const bad = await b.evaluate(async () => {
    window.requested = [];
    return window.cached(true);
  });
  assert.ok(bad);
  await switchChat(coldChat, 'большой ответ 921');
  assert.equal((await last.innerText()).trim(), message(201));
  const asked = await b.evaluate(() => window.requested);
  assert.deepEqual(
    asked.filter((h) => hashes.includes(h)),
    [bad],
  );
  assert.deepEqual(await a.evaluate(() => window.started), [cold]);
  assert.equal(turns, 4);
  assert.equal(await a.locator('#prompt').inputValue(), 'Локальный черновик');
  await b.locator('.history').evaluate((node) => (node.scrollTop = 0));
  await delay(550);
  await b.screenshot({ path: resolve('.tmp/device-history.png') });
  await a.locator('button[title="Устройства"]').click();
  await access.selectOption('0');
  await b.getByText('Доступ не выдан', { exact: true }).waitFor();
  await b.waitForFunction(async () => (await window.cached()).length === 0);
  assert.equal(await b.locator('#prompt').count(), 0);
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await button(b, 'Устройства').first().click();
  await button(a, 'Закрыть').click();
  await button(a, 'Действия проекта: demo-project').click();
  await a.locator('.project-actions .option').filter({ hasText: 'Передать проект' }).click();
  await a.locator('.project-actions .peer').filter({ hasText: 'Телефон' }).click();
  await a.getByLabel('Добавить историю Pi').check();
  await button(a, 'Отправить копию').click();
  await button(b, 'Принять по LAN').click();
  await button(b, 'Доверяю, открыть').waitFor();
  assert.ok(await button(b, 'Доверяю, открыть').isDisabled());
  const data = join(base, 'client/data');
  const inbox = join(data, 'link/Received');
  const received = join(
    inbox,
    readdirSync(inbox).find((n) => n.startsWith('Axiom-')),
  );
  const copy = join(received, 'project');
  assert.equal(readFileSync(join(copy, 'readme.txt'), 'utf8'), 'Проект с историей');
  assert.ok(!existsSync(join(copy, '.env')));
  const sessions = join(received, 'sessions');
  const names = readdirSync(sessions);
  assert.equal(names.length, 1);
  const history = readFileSync(join(sessions, names[0]), 'utf8');
  assert.ok(history.includes('Ответ клиенту 721'));
  assert.ok(!history.includes('Локальный черновик'));
  await a.getByText('Копия доставлена', { exact: true }).waitFor();
  writeFileSync(join(project, 'readme.txt'), 'После синхронизации');
  await a.locator('.project-actions .option').filter({ hasText: 'Синхронизировать' }).click();
  await a.locator('.project-actions .peer').filter({ hasText: 'Телефон' }).click();
  await button(a, 'Отправить изменения').click();
  await button(b, 'Сравнить файлы').click();
  await button(b, 'Применить изменения').waitFor();
  assert.equal(readFileSync(join(copy, 'readme.txt'), 'utf8'), 'Проект с историей');
  await button(b, 'Применить изменения').click();
  await a.getByText('Обновлено файлов: 1', { exact: true }).waitFor();
  assert.equal(readFileSync(join(copy, 'readme.txt'), 'utf8'), 'После синхронизации');
  assert.equal(readFileSync(join(sessions, names[0]), 'utf8'), history);
  await button(a, 'Закрыть действия проекта').click();
  await a.locator('.sidebar button[title="Устройства"]').click();
  // Provide a private managed Pi exactly like the offline runtime test. No
  // changes to the installed engine, the factory directory or the registry.
  const id = crypto.randomUUID(),
    runtime = join(data, 'pi/runtime');
  mkdirSync(runtime, { recursive: true });
  const { cpSync } = await import('node:fs');
  cpSync(join(exe, '../pi'), join(runtime, id), { recursive: true });
  writeFileSync(join(runtime, 'active.json'), JSON.stringify({ current: id }));
  await button(b, 'Включить локальный Pi').click();
  await b.evaluate(() => localStorage.setItem('local-pi', 'true'));
  await b.reload();
  await b.getByText('С чего начнём?', { exact: true }).waitFor();
  await b.locator('.sidebar button[title="Устройства"]').click();
  await b.getByText('Рабочий ПК', { exact: true }).first().waitFor();
  await access.selectOption('1');
  await button(b, 'Открыть чаты').click();
  await b.locator('.peer-chat').first().waitFor();
  await button(b, 'На это устройство').click();
  await b.locator('.sidebar button[title="Устройства"]').click();
  // Completed copies remain available after installing Pi and restarting.
  await button(b, 'Доверяю, открыть').click();
  await b.getByText('Pi подключён', { exact: true }).waitFor();
  await b.locator('.projects').getByText('Локальный запрос', { exact: true }).first().click();
  await b.getByText('Ответ клиенту 721', { exact: false }).first().waitFor();
  assert.equal(await a.locator('#prompt').inputValue(), 'Локальный черновик');
  assert.equal(turns, 4);
  // Reopening a copy must not overwrite an existing session, or re-add a
  // duplicate with another filename. Dismissing only clears the notification.
  const imported = await b.evaluate(async (cwd) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const args = { profile: 'axiom', cwd, limit: 30 };
    const before = await invoke('list_sessions', args);
    await invoke('import_project', { profile: 'axiom', path: cwd, cwd });
    return { before, after: await invoke('list_sessions', args) };
  }, copy);
  assert.equal(imported.before.length, 1);
  assert.deepEqual(imported.after, imported.before);
  await b.locator('.sidebar button[title="Устройства"]').click();
  await button(b, 'Скрыть').click();
  await button(b, 'Доверяю, открыть').waitFor({ state: 'detached' });
  assert.ok(!existsSync(join(received, 'received.json')) && existsSync(join(copy, 'readme.txt')));
  // Repeat with NO project or Pi worker opened on the computer after restart.
  await a.reload();
  await a.getByText('С чего начнём?', { exact: true }).waitFor();
  await observe(a);
  await a.locator('.sidebar button[title="Устройства"]').click();
  await access.selectOption('2');
  await button(a, 'Разрешить управление').click();
  await button(a, 'Закрыть').click();
  await button(b, 'Открыть чаты').click();
  await b.getByText('cold-31', { exact: true }).waitFor();
  await currentChat().click();
  await b.getByText('Ответ клиенту 721', { exact: false }).first().waitFor();
  assert.deepEqual(await a.evaluate(() => window.started), [project]);
  await a.getByText('С чего начнём?', { exact: true }).waitFor();
  await button(b, 'Добавить проект на устройстве').click();
  await b.getByLabel('Путь к папке на ПК').fill(unlisted);
  await b.locator('.projects form button').click();
  const folder = b.locator('.peer-project').filter({ hasText: 'not-in-recent' });
  await folder.waitFor();
  assert.deepEqual(await a.evaluate(() => window.started), [project]);
  await folder.getByLabel('Новый чат в проекте').click();
  await b.getByText('Над чем поработаем?', { exact: true }).waitFor();
  await b.locator('#prompt:enabled').waitFor();
  assert.deepEqual(await a.evaluate(() => window.started), [project, unlisted]);
  await a.getByText('С чего начнём?', { exact: true }).waitFor();
  assert.equal(turns, 4);
  assert.deepEqual(issues, []);
  console.log(
    'OK · QR, mutual access, text + image upload, remote edit + retry, independent drafts, 33 projects, 265 saved chats, 202 rows across compaction, LAN reconnect with draft + scroll, verified cache repair, revocation + purge, LAN import, restart, new unlisted folder',
  );
} catch (e) {
  for (const [i, p] of pages.entries()) {
    console.log(
      i,
      (
        await p
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(0, 1350),
    );
    await p.screenshot({ path: resolve(`.tmp/device-failed-${i}.png`) }).catch(() => {});
  }
  console.log(issues);
  throw e;
} finally {
  for (const browser of browsers) await browser.close().catch(() => {});
  for (const app of apps) if (app.exitCode == null) app.kill();
  server.closeAllConnections();
  server.close();
  await delay(1000);
  try {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    console.warn('Temporary files:', base);
  }
}
