// Real keyboard, real pseudoconsole, only the temporary Pi profile and fixture project.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

async function until(test, label, ms = 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await test()) return;
    await delay(100);
  }
  throw Error(`Timed out: ${label}`);
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function sendLine(page, view, line) {
  await view.locator('textarea.xterm-helper-textarea').focus();
  await view.locator('.xterm').evaluate((term, line) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', line);
    term.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, line);
  await page.keyboard.press('Enter');
}

// Leave a live descendant in a hidden tab to check teardown by the actual window lifecycle.
export async function leaveTerminal({ page, button, base, expectedDir, expectedProfile, reason }) {
  const marker = join(base, `${reason}.json`);
  const script = join(base, `child ${reason}.mjs`);
  writeFileSync(
    script,
    `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({pid:process.pid,cwd:process.cwd(),profile:process.env.PI_CODING_AGENT_DIR}));
setInterval(()=>{},1000);`,
  );
  await page.evaluate(() => localStorage.setItem('terminal:shell', 'cmd'));
  await button('Терминал').click();
  const view = page.locator('.terminal .surface:not(.hidden)');
  await view.locator('.xterm-rows').filter({ hasText: '>' }).waitFor();
  await sendLine(page, view, `node "${script}"`);
  await until(() => existsSync(marker), 'waiting for child');
  const { pid, cwd, profile } = JSON.parse(readFileSync(marker, 'utf8'));
  assert.equal(cwd, expectedDir ?? homedir());
  assert.equal(profile, expectedProfile);
  await button('Скрыть терминал').click();
  assert.ok(alive(pid));
  return async () => {
    await until(() => !alive(pid), `cleanup on ${reason}`);
    console.log(`OK · hidden terminal process tree stopped on ${reason}`);
  };
}

export async function testTerminal({ page, button, text, prompt, project, profile, runtime, screenshot }) {
  const view = page.locator('.terminal .surface:not(.hidden)');
  const screen = view.locator('.xterm-rows');
  const output = async () => await screen.innerText({ timeout: 1800 });
  const paste = (line) => sendLine(page, view, line);
  async function expectLine(value) {
    try {
      await until(async () => (await output()).includes(value), value);
    } catch (e) {
      console.log('PTY output:', await view.innerText());
      throw e;
    }
  }
  async function read(name) {
    const path = join(project, `${name}.json`);
    try {
      await until(() => existsSync(path), name);
    } catch (e) {
      console.log('PTY output:', await view.innerText());
      throw e;
    }
    return JSON.parse(readFileSync(path, 'utf8'));
  }
  writeFileSync(
    join(project, 'probe.mjs'),
    `import fs from 'node:fs';
import path from 'node:path';
const name=process.argv[2];
const root=process.env.PI_CODING_AGENT_DIR;
if(name==='skill'){
 if(root!==${JSON.stringify(profile)})throw new Error('not the temporary profile');
 const dir=path.join(root,'skills','tty-demo');
 fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(path.join(dir,'SKILL.md'),'---\\nname: tty-demo\\ndescription: Terminal settings refresh.\\n---\\nOnly a test.');
}
fs.writeFileSync(name+'.json', JSON.stringify({cwd:process.cwd(), profile:root, sessions:process.env.PI_CODING_AGENT_SESSION_DIR, pi:process.env.AXIOM2_PI_CLI,bin:process.env.PATH.split(';')[0], tty:process.stdin.isTTY&&process.stdout.isTTY, rows:process.stdout.rows,cols:process.stdout.columns,pid:process.pid}));
if(name==='flood')for(let i=0;i<3500;i++)console.log('row',i,'• Проверка потока '.repeat(5));
console.log('\\x1b[32m'+name.toUpperCase()+'ГОТОВО\\x1b[0m');
if(name==='wait'||name==='stop'||name==='switch')setInterval(()=>{},1000);
`,
  );
  assert.equal(await page.locator('.xterm').count(), 0);
  await prompt.fill('Оставь черновик');
  await page.keyboard.press('Control+Backquote');
  await screen.waitFor();
  await expectLine('demo-project');
  assert.ok(await view.locator('textarea').evaluate((el) => el === document.activeElement));
  await paste('node probe.mjs first');
  const first = await read('first');
  console.log('PTY dimensions:', first.cols, first.rows);
  assert.equal(first.cwd, project);
  assert.equal(first.profile, profile);
  assert.equal(first.sessions, undefined);
  assert.equal(first.tty, true);
  if (runtime === 'bundled') assert.equal(first.bin, resolve('src-tauri/target/release/pi'));
  else assert.ok(first.pi?.endsWith('cli.js') || existsSync(join(first.bin, 'pi.exe')));
  await expectLine('FIRSTГОТОВО');
  await paste('pi --version');
  await expectLine('1.10.0');
  await page.locator('.toast').waitFor({ state: 'hidden' });
  await page.screenshot({ path: screenshot('terminal') });
  console.log('OK · profile, shell, TTY, UTF-8, Pi --version');
  const line = screen.locator(':scope > div').filter({ hasText: 'FIRSTГОТОВО' }).last();
  // xterm renders pointer-transparent rows and handles selection on the screen above them.
  const row = await line.boundingBox();
  await page.mouse.dblclick(row.x + 12, row.y + row.height / 2);
  await button('Вставить выделенное в чат').click();
  assert.match(await prompt.inputValue(), /^Оставь черновик[\s\S]+FIRSTГОТОВО/);
  await prompt.fill('Оставь черновик');
  const grip = await button('Изменить высоту терминала').boundingBox();
  await page.mouse.move(grip.x + 65, grip.y + 4);
  await page.mouse.down();
  await page.mouse.move(grip.x + 65, grip.y - 78, { steps: 5 });
  await page.mouse.up();
  await delay(350);
  await paste('node probe.mjs resized');
  assert.ok((await read('resized')).rows > first.rows);
  await paste('node probe.mjs stop');
  const stop = await read('stop');
  await expectLine('STOPГОТОВО');
  await page.keyboard.press('Control+c');
  await until(() => !alive(stop.pid), 'Ctrl+C');
  // PowerShell flushes its input buffer on Ctrl+C, after the child has exited.
  // Wait for the next prompt instead of typing into the interrupt handler.
  await until(async () => /PS [^\n]*demo-project>\s*$/.test(await output()), 'prompt after Ctrl+C');
  await paste('node probe.mjs wait');
  const wait = await read('wait');
  await expectLine('WAITГОТОВО');
  await page.keyboard.press('Control+Backquote');
  await screen.waitFor({ state: 'hidden' });
  assert.ok(alive(wait.pid));
  await button('Терминал').click();
  await expectLine('WAITГОТОВО');
  await page.getByLabel('Оболочка новой вкладки').selectOption('cmd');
  await button('CMD 2').waitFor();
  await expectLine('demo-project');
  await paste('node probe.mjs cmd');
  assert.equal((await read('cmd')).profile, profile);
  await paste('pi --version');
  await expectLine('1.10.0');
  await paste('exit');
  await text('Процесс завершён').waitFor();
  await button('Запустить заново').click();
  await expectLine('demo-project');
  await page.getByLabel('Оболочка новой вкладки').selectOption('bash');
  await button('Git Bash 3').waitFor();
  await expectLine('demo-project');
  await paste('node probe.mjs bash');
  assert.equal((await read('bash')).profile, profile);
  await paste('pi --version');
  await expectLine('1.10.0');
  await button('Развернуть терминал').click();
  await paste('node probe.mjs flood');
  await expectLine('FLOODГОТОВО');
  await button('Восстановить высоту').click();
  await button('Переключить тему').click();
  await page.screenshot({ path: screenshot('terminal-light') });
  await button('Переключить тему').click();
  await button('Закрыть терминал 1').click();
  await until(() => !alive(wait.pid), 'child cleanup');
  console.log(
    'OK · selection, drag resize, Ctrl+C, hide/restore live child, multi-tab, CMD, Git Bash, restart, backpressure, teardown',
  );
  await paste('pi mcp add tty-check -- node "../stdio fixture.mjs"');
  await until(
    () => readFileSync(join(profile, 'mcp.json'), 'utf8').includes('tty-check'),
    'mcp add in private profile',
  );
  await paste('node probe.mjs skill');
  await read('skill');
  await button('Применить изменения').waitFor({ timeout: 9000 });
  await page.screenshot({ path: screenshot('terminal-settings') });
  await button('Применить изменения').click();
  await text('Настройки Pi применены').waitFor({ timeout: 15000 });
  assert.equal(await prompt.inputValue(), 'Оставь черновик');
  await prompt.fill('/skill:tty');
  await page.locator('.slash-menu').getByText('/skill:tty-demo', { exact: true }).waitFor();
  await prompt.fill('');
  await paste('node probe.mjs switch');
  const child = await read('switch');
  await button('Скрыть терминал').click();
  await page.locator('.md strong').filter({ hasText: 'проверен' }).waitFor();
  assert.ok(alive(child.pid));
  return async () => {
    await until(() => !alive(child.pid), 'child cleanup on profile switch');
    assert.equal(await page.locator('.xterm').count(), 0);
    console.log(
      'OK · manual reload finds new skill; draft + history intact, profile switch stops hidden terminals',
    );
  };
}
