// Real Windows installer smoke test. Never operate on a pre-existing installation.
import assert from 'node:assert/strict';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const exe = resolve(`src-tauri/target/release/bundle/nsis/Axiom2_${version}_x64-setup.exe`);
const reg = (hive) =>
  spawnSync(
    'reg.exe',
    ['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Axiom2`, '/reg:64'],
    { encoding: 'utf8' },
  );
const shortcut = join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/Axiom2.lnk');
if (!existsSync(exe) || reg('HKCU').status !== 1 || reg('HKLM').status !== 1 || existsSync(shortcut)) {
  throw Error('Run pnpm installer first; requires a clean machine without Axiom2.');
}
mkdirSync('.tmp', { recursive: true });
const base = mkdtempSync(resolve('.tmp/setup-'));
const dest = join(base, 'Приложения с пробелами', 'Axiom2');
const uninstall = join(dest, 'uninstall.exe');
const sentinel = join(dest, 'мой файл.txt');
let child, browser, page;
const btn = (name) => page.getByRole('button', { name, exact: true });
const shot = (name) => page.screenshot({ path: resolve(`.tmp/installer-${name}.png`) });
async function start({ maintenance = false } = {}) {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  child = spawn(exe, maintenance ? ['/Maintenance'] : [], {
    stdio: 'ignore',
    env: {
      ...process.env,
      AXIOM2_UPDATE_FROM: '',
      AXIOM2_DATA_DIR: join(base, 'data'),
      PI_CODING_AGENT_DIR: join(base, 'pi-profile'),
      PI_OFFLINE: '1',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
    },
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    assert.equal(child.exitCode, null, 'Installer exited before opening');
    try {
      if ((await fetch(url + '/json/version')).ok) break;
    } catch {}
    await wait(120);
  }
  browser = await chromium.connectOverCDP(url, { timeout: 3000 });
  const context = browser.contexts()[0];
  page = context.pages()[0] || (await context.waitForEvent('page', { timeout: 5000 }));
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => console.error(e.message));
  await page.locator('#destination').waitFor();
  await page.evaluate(() => document.fonts.ready);
  await wait(350);
}
async function close() {
  await page.keyboard.press('Escape').catch(() => {});
  await browser.close().catch(() => {});
  if (child.exitCode == null) await once(child, 'exit', { signal: AbortSignal.timeout(6000) });
  assert.equal(child.exitCode, 0);
  page = browser = child = null;
}
async function finish(action) {
  await btn(action).click();
  await page.locator('role=alert').or(btn('Запустить Axiom2')).first().waitFor({ timeout: 30000 });
  assert.equal(await page.getByRole('alert').count(), 0, await page.locator('body').innerText());
  assert.ok(existsSync(uninstall));
  assert.ok(existsSync(shortcut));
  assert.equal(reg('HKCU').status, 0);
  assert.equal(reg('HKLM').status, 1);
  await shot('done');
  await close();
}
try {
  await start();
  await shot('welcome');
  const input = page.locator('#destination');
  assert.ok((await input.inputValue()).endsWith('\\Axiom2'));
  await page.getByRole('button', { name: /Для всех пользователей/ }).click();
  const machineDir = join(process.env.ProgramFiles, 'Axiom2');
  assert.equal(await input.inputValue(), machineDir);
  await wait(250);
  await shot('machine');
  assert.ok(await btn('Установить').isEnabled());
  // Exercise the real NSIS path check, not just the WebView preview. /Repair cannot
  // install anything without a matching registration (checked above). Valid paths
  // should reach the permission check (14) or, if already elevated, missing copy (11).
  const probe = (dir) =>
    spawnSync(exe, ['/S', '/AllUsers', '/Repair', '/D=' + dir], {
      windowsVerbatimArguments: true,
      timeout: 10000,
    }).status;
  const fresh = join(process.env.ProgramFiles, `Новая папка ${process.pid}`, 'Axiom2');
  assert.ok(!existsSync(fresh));
  for (const dir of [machineDir, fresh]) {
    const code = probe(dir);
    assert.ok([14, 11].includes(code), `NSIS rejected valid ${dir} with code ${code}`);
  }
  assert.ok(!existsSync(fresh));
  assert.equal(probe(process.env.ProgramFiles), 19);
  assert.equal(probe(process.env.ProgramFiles + '\\..\\Temp\\Axiom2'), 19);
  assert.equal(probe(dest), 19);
  console.log('OK · NSIS accepts missing Program Files subfolders and rejects out-of-scope paths');
  await input.fill(dest);
  await page.getByText(/Для всех пользователей выберите подпапку/).waitFor();
  assert.ok(await btn('Установить').isDisabled());
  await page.getByRole('button', { name: /Только для меня/ }).click();
  mkdirSync(dest, { recursive: true });
  writeFileSync(sentinel, 'keep');
  await input.fill(dest);
  await page.getByText(/Папка не пуста/).waitFor();
  await shot('occupied');
  assert.ok(await btn('Установить').isDisabled());
  const conflict = spawnSync(exe, ['/S', '/D=' + dest], { windowsVerbatimArguments: true, timeout: 10000 });
  assert.equal(conflict.status, 10);
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
  unlinkSync(sentinel);
  const portable = join(dest, 'axiom2.exe');
  writeFileSync(portable, 'not a managed installation');
  await input.fill(dest + '2');
  await input.fill(dest);
  await page.getByText(/незарегистрированная копия/).waitFor();
  assert.ok(await btn('Установить').isDisabled());
  unlinkSync(portable);
  await input.fill(dest + '2');
  await input.fill(dest);
  await finish('Установить');
  console.log('OK · installed in', dest);
  assert.equal(
    execFileSync(join(dest, 'pi/pi.exe'), ['--version'], {
      env: { ...process.env, PI_CODING_AGENT_DIR: join(base, 'pi-profile') },
      encoding: 'utf8',
    }).trim(),
    '1.10.0',
  );
  writeFileSync(sentinel, 'keep');
  unlinkSync(join(dest, 'pi/README.md'));
  await start();
  const picker = page.locator('#destination');
  const checkUpdate = async () => {
    await page.locator('.update-controls .primary:enabled').waitFor();
    assert.ok(await picker.isEditable());
    assert.ok(await btn('Обзор…').isEnabled());
    assert.ok(await btn('Обновить').isEnabled());
    assert.ok(await btn('Отменить').isEnabled());
    assert.equal(await page.getByRole('checkbox').count(), 0);
    assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'), '0');
    assert.equal(await page.getByRole('alert').count(), 0);
  };
  assert.equal(await picker.inputValue(), dest);
  await checkUpdate();
  await shot('update');
  const other = dest + '2';
  await picker.press('End');
  await picker.press('2');
  await page.getByText(/сначала удалите прежнюю копию/).waitFor();
  assert.ok(await picker.evaluate((el) => el === document.activeElement));
  assert.equal(await picker.inputValue(), other);
  assert.equal(await page.getByRole('checkbox').count(), 2);
  assert.equal(await page.getByRole('progressbar').count(), 0);
  assert.ok(await btn('Установить').isDisabled());
  await shot('other-path');
  await btn('Удалить прежнюю копию…').click();
  await page.getByText(dest, { exact: true }).waitFor();
  await btn('Назад').click();
  assert.equal(await picker.inputValue(), other);
  await picker.fill(base);
  await page.getByText(/Папка не пуста/).waitFor();
  await picker.fill(dest.toUpperCase() + '\\');
  await checkUpdate();
  await picker.fill(other);
  await btn('К установленной копии').click();
  assert.equal(await picker.inputValue(), dest);
  await checkUpdate();
  assert.ok(!existsSync(other));
  await btn('Отменить').click();
  await close();
  assert.ok(!existsSync(join(dest, 'pi/README.md')));
  await start({ maintenance: true });
  assert.equal(await page.locator('#destination').inputValue(), dest);
  await shot('repair');
  await finish('Восстановить');
  assert.ok(existsSync(join(dest, 'pi/README.md')));
  console.log('OK · editable update path, install/update round trip, cancel, /Maintenance repair');
  await start({ maintenance: true });
  assert.equal(await page.locator('#destination').inputValue(), dest);
  await btn('Удалить…').click();
  await shot('remove');
  await btn('Удалить').click();
  await btn('Установить').waitFor({ timeout: 16000 });
  await close();
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
  assert.equal(reg('HKCU').status, 1);
  assert.ok(!existsSync(uninstall) && !existsSync(join(dest, 'axiom2.exe')) && !existsSync(shortcut));
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  console.log('OK · uninstalled, unrelated files preserved, registry and Start menu clean');
} catch (e) {
  if (page && !page.isClosed()) {
    console.error(await page.locator('body').innerText().catch(String));
    await shot('failed').catch(() => {});
  }
  if (child?.pid && child.exitCode == null)
    spawnSync('taskkill.exe', ['/pid', String(child.pid), '/T', '/F']);
  // Only the uninstaller created in this unique test directory, never a registry command.
  if (existsSync(uninstall)) spawnSync(uninstall, ['/S'], { timeout: 10000 });
  console.error('Test directory:', base);
  throw e;
}
