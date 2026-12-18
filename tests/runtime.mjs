// Opt-in Windows E2E: real official GitHub releases, no real profiles or model calls.
import { chromium } from 'playwright-core';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { sendLine } from './terminal.mjs';

const previous = '1.9.0';
const checksum = '932913987c410707e6c9f6aed63492d5ef12415ff1a07507f4d8bb913d500d2e';
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
mkdirSync('.tmp', { recursive: true });
const archive = resolve(`.tmp/pi-${previous}.zip`);
if (!existsSync(archive) || hash(archive) !== checksum) {
  execFileSync('curl.exe', [
    '--proto',
    '=https',
    '--proto-redir',
    '=https',
    '-fsSL',
    '--retry',
    '2',
    '-o',
    archive,
    `https://github.com/earendil-works/pi/releases/download/v${previous}/pi-windows-x64.zip`,
  ]);
}
assert.equal(hash(archive), checksum);
const base = mkdtempSync(resolve('.tmp/runtime-test-'));
const exe = join(base, 'axiom2.exe');
copyFileSync(resolve('src-tauri/target/release/axiom2.exe'), exe);
const factory = join(base, 'pi');
mkdirSync(factory);
execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', factory]);
const original = hash(join(factory, 'pi.exe'));
const terminal = join(base, 'unused-terminal');
const data = join(base, 'data');
const root = join(data, 'pi/runtime');
const server = createServer().listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
server.close();
const url = `http://127.0.0.1:${port}`;
const child = spawn(exe, [], {
  cwd: base,
  stdio: 'ignore',
  env: {
    ...process.env,
    PI_OFFLINE: '1',
    PI_CODING_AGENT_DIR: terminal,
    AXIOM2_DATA_DIR: data,
    WEBVIEW2_USER_DATA_FOLDER: join(base, 'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
  },
});
let browser, page;
try {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url + '/json/version')).ok) break;
    } catch {}
    await wait(120);
  }
  browser = await chromium.connectOverCDP(url, { timeout: 3000 });
  const context = browser.contexts()[0];
  page = context.pages()[0] || (await context.waitForEvent('page', { timeout: 5000 }));
  page.setDefaultTimeout(7500);
  const button = (name) => page.getByRole('button', { name });
  const click = async (name) => button(name).click();
  const waitFor = async (name, timeout = 30000) => {
    await button(name).or(page.getByRole('alert')).first().waitFor({ timeout });
    assert.equal(await page.getByRole('alert').count(), 0, await page.locator('body').innerText());
  };
  // Re-run `pi` in the old tab after each runtime change, then start a fresh tab.
  const view = page.locator('.terminal .surface:not(.hidden)');
  const versionInTab = async (version, count = 1) => {
    const rows = view.locator('.xterm-rows');
    await rows.filter({ hasText: 'update-project' }).waitFor();
    await sendLine(page, view, 'pi --version');
    await rows
      .locator(':scope > div')
      .filter({ hasText: version })
      .nth(count - 1)
      .waitFor();
  };
  const beforeChange = async (from) => {
    await button(/^Pi подключён$/).waitFor();
    await click(/^Терминал$/);
    await versionInTab(from);
    await click(/^Pi подключён$/);
  };
  const afterChange = async (from, to) => {
    await click(/^Закрыть настройки$/);
    await versionInTab(from, 2);
    await click(/^Открыть здесь$/);
    await versionInTab(to);
  };
  await button(/^Встроенный Pi$/).waitFor();
  const project = join(base, 'update-project');
  mkdirSync(project);
  await page.evaluate((path) => localStorage.setItem('recent:axiom', JSON.stringify([path])), project);
  await page.reload();
  await click(/^update-project$/);
  await beforeChange(previous);
  await button(/Встроенный Pi 1\.9\.0/).waitFor();
  await click('Проверить обновления Pi');
  await waitFor(/^Установить Pi /);
  const version = (await button(/^Установить Pi /).innerText()).trim().split(' ').at(-1);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  console.log(`GitHub: ${previous} → ${version}`);
  await click(/^Установить Pi /);
  await waitFor(/Вернуть Pi /, 325000);
  await page.getByText('Pi подключён', { exact: true }).waitFor();
  await page.screenshot({ path: resolve('.tmp/pi-updated.png') });
  const selection = () => JSON.parse(readFileSync(join(root, 'active.json'), 'utf8'));
  const current = selection().current;
  assert.ok(current);
  assert.equal(JSON.parse(readFileSync(join(root, current, 'package.json'), 'utf8')).version, version);
  assert.equal(hash(join(factory, 'pi.exe')), original);
  await afterChange(previous, version);
  await page.reload();
  await click(/^update-project$/);
  await beforeChange(version);
  await button(`Встроенный Pi ${version}`).waitFor();
  await click('Проверить обновления Pi');
  await page.getByText('Установлена последняя стабильная версия Pi.').waitFor({ timeout: 25000 });
  await click(`Вернуть Pi ${previous}`);
  await page.getByText(`Встроенный Pi ${previous} готов к работе.`).waitFor({ timeout: 30000 });
  await page.getByText('Pi подключён', { exact: true }).waitFor();
  await afterChange(version, previous);
  assert.equal(selection().current, null);
  assert.equal(hash(join(factory, 'pi.exe')), original);
  assert.ok(!existsSync(terminal));
  console.log(
    'OK · real GitHub download, verified startup, activation, reload, rollback, PTY version pinning',
  );
} catch (e) {
  if (page) {
    await page.screenshot({ path: resolve('.tmp/pi-update-failure.png') }).catch(() => {});
    console.error(await page.locator('body').innerText().catch(String));
  }
  throw e;
} finally {
  await browser?.close().catch(() => {});
  if (child.exitCode == null) child.kill();
  await wait(400);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
