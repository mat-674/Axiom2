// Real WebView2, bundled Pi, app-managed CLIProxyAPI and a local fake upstream.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const base = mkdtempSync(resolve('.tmp/proxy-test-'));
const data = join(base, 'data');
const project = join(base, 'proxy-project');
mkdirSync(project);
mkdirSync(join(data, 'pi/agent'), { recursive: true });
writeFileSync(join(data, 'pi/agent/settings.json'), JSON.stringify({ retry: { enabled: false } }));
const requests = [];
const upstream = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (req.url != '/v1/chat/completions' || req.headers.authorization !== 'Bearer upstream-secret')
    return res.writeHead(403).end();
  const { model, messages } = JSON.parse(Buffer.concat(chunks).toString());
  requests.push(messages);
  if (requests.length === 1)
    return res
      .writeHead(400, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { message: 'failure-777' } }));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish_reason] of [
    [{ role: 'assistant', content: 'reply-' + requests.length }, null],
    [{}, 'stop'],
  ])
    res.write(
      `data: ${JSON.stringify({ id: 'run', model, object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  res.end('data: [DONE]\n\n');
}).listen(0, '127.0.0.1');
await once(upstream, 'listening');
const reservation = createServer().listen(0, '127.0.0.1');
await once(reservation, 'listening');
const { port } = reservation.address();
reservation.close();
const app = spawn(resolve('src-tauri/target/release/axiom2.exe'), [], {
  cwd: base,
  stdio: 'ignore',
  env: {
    ...process.env,
    PI_OFFLINE: '1',
    AXIOM2_DATA_DIR: data,
    PI_CODING_AGENT_DIR: join(base, 'unused'),
    WEBVIEW2_USER_DATA_FOLDER: join(base, 'wv2'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
  },
});
let browser, page;
try {
  for (let i = 0; i < 100 && !browser; i++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 2000 });
    } catch {
      await wait(150);
    }
  }
  const ctx = browser.contexts()[0];
  page = ctx.pages()[0] || (await ctx.waitForEvent('page'));
  page.setDefaultTimeout(15000);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const proxy = (action) =>
    page.evaluate((action) => window.__TAURI_INTERNALS__.invoke('proxy_control', { action }), action);
  await button('Подключить модель').waitFor();
  await page.evaluate((project) => {
    localStorage.setItem('recent:axiom', JSON.stringify([project]));
    localStorage.setItem('runtime', 'bundled');
  }, project);
  await page.reload();
  await button('Подключить модель').click();
  await page.locator('.proxy .header').click();
  await page.locator('.proxy summary').click();
  await page.getByLabel('Адрес API').fill(`http://127.0.0.1:${upstream.address().port}/v1`);
  await page.getByLabel('Ключ API').fill('upstream-secret');
  await page.getByLabel('ID моделей через запятую').fill('proxy-fixture');
  await button('Сохранить подключение').click();
  await button('Включить CLIProxyAPI').click();
  await button('Обновить модели').waitFor();
  const status = await proxy({ op: 'status' });
  assert.ok(status.running);
  assert.deepEqual(status.available, ['proxy-fixture']);
  assert.ok(!JSON.stringify(status).includes('secret'));
  const url = `http://127.0.0.1:${status.port}`;
  assert.equal((await fetch(url + '/v1/models')).status, 401);
  assert.equal((await fetch(url + '/v8/management/credentials')).status, 401);
  await button('Открыть панель управления').waitFor();
  const panelUrl = new URL(await proxy({ op: 'panel' }));
  assert.equal(panelUrl.origin + panelUrl.pathname, url + '/management.html');
  assert.match(panelUrl.hash, /^#axiom=[a-f0-9]{64}$/);
  // A second tap can happen before the browser finishes opening the first tab.
  const second = new URL(await proxy({ op: 'panel' }));
  assert.notEqual(second.hash, panelUrl.hash);
  const ticket = panelUrl.hash.slice(7);
  const exchange = (origin) =>
    fetch(url + '/axiom/exchange', {
      method: 'POST',
      headers: { Origin: origin, 'X-Axiom-Ticket': ticket },
    });
  assert.equal((await exchange('https://example.test')).status, 403);
  const panelBrowser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome' });
  try {
    const panel = await panelBrowser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      locale: 'en-US',
    });
    panel.setDefaultTimeout(15000);
    const configUrl = url + '/v8/management/config';
    const gate = Promise.withResolvers();
    await panel.route('**/*', async (route) => {
      const target = route.request().url();
      if (new URL(target).origin !== url) return route.abort();
      if (target === configUrl) await gate.promise;
      return route.continue();
    });
    const connecting = panel.waitForRequest(configUrl);
    await panel.goto(panelUrl.href, { waitUntil: 'commit' });
    const auth = (await connecting).headers().authorization;
    assert.match(auth, /^Bearer [a-f0-9]{32}$/);
    assert.equal((await exchange(url)).status, 401, 'ticket is single use');
    assert.equal(panel.url(), url + '/management.html');
    await panel.getByText('Вход в CLIProxyAPI…').waitFor();
    assert.equal(await panel.locator('input[type=password]').count(), 0);
    gate.resolve();
    const dashboard = panel.getByRole('link', { name: 'Manage providers' });
    await dashboard.waitFor();
    // Android may reuse a tab. A bare change to #axiom=… would hit the SPA router.
    const again = panel.waitForResponse(url + '/axiom/exchange');
    await panel.goto(second.href);
    assert.equal((await again).status(), 200);
    await dashboard.waitFor();
    assert.equal(panel.url(), url + '/management.html');
    assert.equal(await panel.evaluate(() => localStorage.getItem('isLoggedIn')), null);
    await dashboard.click();
    await panel.getByRole('button', { name: 'New OpenAI Compatible' }).click();
    await panel.getByLabel('Name', { exact: true }).fill('test-panel');
    await panel
      .getByLabel('Base URL', { exact: true })
      .fill(`http://127.0.0.1:${upstream.address().port}/v1`);
    await panel.getByPlaceholder('Enter API key').fill('fake-panel-key');
    await panel.getByText('Custom models', { exact: true }).click();
    await panel.getByPlaceholder('Model name').fill('panel-fixture');
    const saved = panel.waitForResponse(
      (r) => r.url() === configUrl + '/api-keys/openai-compatibility' && r.request().method() === 'PUT',
    );
    await panel.getByRole('button', { name: 'Create', exact: true }).click();
    assert.equal((await saved).status(), 200);
    await panel.getByText('test-panel', { exact: true }).first().waitFor();
    await panel.reload();
    await panel.getByText('Откройте панель заново из Axiom2.').waitFor();
    assert.equal(await panel.locator('input[type=password]').count(), 0);
    const patch = await fetch(url + '/v8/management/config', {
      method: 'PATCH',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ routing: { retry: { 'request-retry': 1 } } }),
    });
    assert.equal(patch.status, 200);
  } finally {
    await panelBrowser.close();
  }
  // Codex builds the authorization URL locally. Never open it, follow a
  // redirect, contact a real provider or require an account for this test.
  const login = await proxy({ op: 'login', provider: 'codex' });
  assert.equal(new URL(login.url).origin, 'https://auth.openai.com');
  assert.equal(await proxy({ op: 'poll' }), false);
  await proxy({ op: 'cancel' });
  await button('Закрыть настройки').click();
  await button('proxy-project').click();
  await button('Выбрать модель').click();
  await page.getByRole('dialog').getByText('proxy-fixture', { exact: true }).first().click();
  const prompt = page.getByLabel('Сообщение', { exact: true });
  await prompt.fill('Original 777');
  await prompt.press('Enter');
  await button('Продолжить').waitFor();
  assert.equal(requests.length, 1);
  await prompt.fill('Unrelated draft');
  await button('Продолжить').click();
  await page.locator('.history').getByText('reply-2').waitFor();
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(await prompt.inputValue(), 'Unrelated draft');
  assert.equal(await page.locator('.history .user').count(), 1);
  await button('Изменить сообщение').first().click();
  const edit = page.locator('.history textarea');
  assert.equal(await edit.inputValue(), 'Original 777');
  await edit.fill('Cancelled');
  await edit.press('Escape');
  assert.equal(requests.length, 2);
  await button('Изменить сообщение').first().click();
  assert.equal(await edit.inputValue(), 'Original 777');
  await edit.fill('Replacement 888');
  await page.locator('.revision button.primary').click();
  await page.locator('.history').getByText('reply-3').waitFor();
  assert.equal(await prompt.inputValue(), 'Unrelated draft');
  assert.match(JSON.stringify(requests[2]), /Replacement 888/);
  assert.doesNotMatch(JSON.stringify(requests[2]), /Original 777|failure-777|reply-2|Unrelated draft/);
  assert.equal(await page.locator('.history .user').count(), 1);
  await page.locator('.projects').getByText('Replacement 888', { exact: true }).first().waitFor();
  await page.keyboard.press('Control+Comma');
  await page.getByRole('dialog').getByRole('button', { name: 'Провайдеры', exact: true }).click();
  await page.locator('.proxy .header').click();
  // Add a provider to a live worker, not by reconnecting the chat. The
  // extension command must never reach the upstream or change the draft.
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.proxyOps = [];
    window.fetch = (url, init) => {
      const cmd = String(url).split('/').at(-1);
      if (cmd === 'start_pi' || cmd === 'stop_pi' || cmd === 'send_pi')
        window.proxyOps.push(JSON.parse(init.body).record?.type ?? cmd);
      return fetch(url, init);
    };
  });
  await page.locator('.proxy summary').filter({ hasText: 'Добавить OpenAI' }).click();
  await page.getByLabel('Название провайдера').fill('hot-fixture');
  await page.getByLabel('Адрес API').fill(`http://127.0.0.1:${upstream.address().port}/v1`);
  await page.getByLabel('Ключ API').fill('hot-secret');
  await page.getByLabel('ID моделей через запятую').fill('hot-model');
  await button('Сохранить подключение').click();
  await page.locator('.proxy .feedback').filter({hasText: 'Выберите модель'}).waitFor();
  await button('Закрыть настройки').click();
  await button('Выбрать модель').click();
  await page.getByRole('dialog').getByText('hot-model', { exact: true }).waitFor();
  await button('Закрыть').click();
  const ops = await page.evaluate(() => window.proxyOps);
  assert.ok(ops.includes('refresh_proxy') && !ops.includes('start_pi') && !ops.includes('stop_pi'), JSON.stringify(ops));
  assert.equal(await prompt.inputValue(), 'Unrelated draft');
  assert.equal(requests.length, 3);
  await page.keyboard.press('Control+Comma');
  await page.getByRole('dialog').getByRole('button', { name: 'Провайдеры', exact: true }).click();
  await page.locator('.proxy .header').click();
  await page.locator('.proxy').getByText('Остановить', { exact: true }).click();
  await button('Включить CLIProxyAPI').waitFor();
  assert.equal((await proxy({ op: 'status' })).running, false);
  await assert.rejects(fetch(url + '/healthz'));
  assert.deepEqual((await proxy({ op: 'start' })).available.sort(), ['hot-model', 'panel-fixture', 'proxy-fixture']);
  const { readFileSync } = await import('node:fs');
  assert.equal(
    JSON.parse(readFileSync(join(data, 'cliproxy/config.yaml'), 'utf8')).routing.retry['request-retry'],
    1,
  );
  await proxy({ op: 'reset' });
  assert.equal(existsSync(join(data, 'cliproxy')), false);
  console.log(
    'OK · real proxy, isolated credentials, Pi catalog, retry, inline branch edit, independent draft, stop and reset',
  );
} catch (e) {
  console.error(
    (
      await page
        ?.locator('body')
        .innerText()
        .catch(() => '')
    )?.slice(-1400),
    'requests:',
    requests.length,
  );
  throw e;
} finally {
  await browser?.close().catch(() => {});
  app.kill();
  upstream.close();
  upstream.closeAllConnections();
  await wait(800);
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
