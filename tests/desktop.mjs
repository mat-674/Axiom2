// Windows desktop acceptance. Real WebView2, real Pi RPC, local OpenAI-compatible fixture.
// CDP is enabled only on the short-lived test process and uses fresh WebView and Pi profiles.
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  readdirSync,
  existsSync,
  copyFileSync,
} from 'node:fs';
import assert from 'node:assert/strict';
import { setupMcp, httpMcp, checkMcp, checkCodeGraph } from './mcp.mjs';
import { testTerminal, leaveTerminal } from './terminal.mjs';
import { checkHistory } from './history.mjs';
import { parallelFixture } from './parallel.mjs';

const exe = resolve('src-tauri/target/release/axiom2.exe');
if (!existsSync(exe)) throw Error('Run pnpm build or pnpm installer first');
mkdirSync('.tmp', { recursive: true });
const base = mkdtempSync(resolve('.tmp/app-test-'));
const data = join(base, 'Axiom2 Data');
const profile = join(data, 'pi/agent');
const terminal = join(base, 'terminal');
const outside = join(terminal, 'external-sessions');
const project = join(base, 'demo-project');
mkdirSync(profile, { recursive: true });
mkdirSync(terminal);
mkdirSync(project);
const withGraph = process.argv.includes('--codegraph');
const withTerminal = process.argv.includes('--terminal');
const terminalMcp = setupMcp(base, terminal);
const terminalSettings = JSON.stringify({ packages: ['npm:terminal-only-test'] });
writeFileSync(join(terminal, 'settings.json'), terminalSettings);
writeFileSync(join(terminal, 'auth.json'), '{}');
const demo = resolve('src-tauri/runtime/pi/examples/extensions/rpc-demo.ts');
if (existsSync(demo)) {
  mkdirSync(join(profile, 'extensions'));
  copyFileSync(demo, join(profile, 'extensions/rpc-demo.ts'));
}
writeFileSync(join(project, 'sample.txt'), 'Axiom2 sample');
// Exercise Pi's actual Git installer, offline, with a skill-only test repository.
const repo = join(base, 'local-source');
const skill = 'desktop-skill';
const slug = 'Axiom2Test/desktop-skill';
const gitEnv = {
  GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: `url.${pathToFileURL(repo).href}.insteadOf`,
  GIT_CONFIG_VALUE_0: `https://github.com/${slug}`,
  GIT_ALLOW_PROTOCOL: 'file',
};
mkdirSync(join(repo, 'skills', skill), { recursive: true });
writeFileSync(
  join(repo, 'skills', skill, 'SKILL.md'),
  `---\nname: ${skill}\ndescription: Check package commands.\n---\nTest only.\n`,
);
function git(...args) {
  execFileSync('git', args, { cwd: repo, env: { ...process.env, ...gitEnv }, stdio: 'pipe' });
}
git('init', '-q');
git('add', '.');
git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture');
const key = 'demo-token-only';
const model = 'axiom-desktop-test';
const runtime = process.argv.includes('--bundled') ? 'bundled' : 'system';
const screenshot = (name) => resolve(`.tmp/${name}.png`);
const server = createServer();
const parallel = parallelFixture();
let turns = 0,
  redirects = 0;
server.on('request', async (req, res) => {
  if (req.url === '/leak') {
    redirects++;
    res.writeHead(500).end();
    return;
  }
  if (req.headers.authorization !== `Bearer ${key}`) {
    res.writeHead(401).end('DO NOT DISPLAY');
    return;
  }
  if (req.url === '/mcp') return httpMcp(req, res);
  if (req.url === '/redirect/models') {
    res.writeHead(302, { Location: '/leak' }).end();
    return;
  }
  if (req.url === '/gateway/v1/models') {
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: [{ id: model }, { id: 'gpt-6.3-astra' }, { id: model }] }));
    return;
  }
  if (req.url !== '/gateway/v1/chat/completions') {
    res.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  if (input.model !== model) {
    res.writeHead(400).end();
    return;
  }
  if (parallel.respond(input, res)) return;
  turns++;
  if (turns === 1) {
    if (input.reasoning_effort !== 'deep') issues.push(`Wrong effort: ${input.reasoning_effort}`);
    const user = input.messages.find((m) => m.role === 'user');
    if (!JSON.stringify(user).includes('fixture text 271')) issues.push('Missing text attachment');
    if (/drop test|not sent/.test(JSON.stringify(user))) issues.push('Removed attachment was sent');
    if (!JSON.stringify(user).includes('data:image/png;base64,')) issues.push('Missing image');
  } else if (turns === 3) {
    const user = input.messages.findLast((m) => m.role === 'user');
    if (!JSON.stringify(user).includes('Test only.')) issues.push('Missing expanded skill in model request');
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const usage = {
    prompt_tokens: 110,
    completion_tokens: 20,
    total_tokens: 130,
    prompt_tokens_details: { cached_tokens: 10 },
    completion_tokens_details: { reasoning_tokens: 6 },
  };
  const chunk = (delta, finish_reason = null) =>
    res.write(
      `data: ${JSON.stringify({ id: 'run' + turns, object: 'chat.completion.chunk', created: 1, model, usage, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  chunk({ role: 'assistant' });
  if (withGraph && turns === 4) {
    const name = 'mcp__codegraph__codegraph_explore';
    if (!input.tools?.some((t) => t.function?.name === name)) issues.push('CodeGraph not declared to model');
    chunk({
      tool_calls: [
        {
          index: 0,
          id: 'call_graph',
          type: 'function',
          function: { name, arguments: JSON.stringify({ query: 'makeMcpGreeting', projectPath: project }) },
        },
      ],
    });
    chunk({}, 'tool_calls');
  } else if (withGraph && turns === 5) {
    const result = input.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_graph');
    if (!JSON.stringify(result ?? {}).includes('CG-verified-314'))
      issues.push('CodeGraph did not return source: ' + JSON.stringify(result ?? {}).slice(0, 320));
    chunk({ content: 'CodeGraph вызван' });
    chunk({}, 'stop');
  } else if (turns === 1) {
    chunk({ reasoning_content: '**Сверяю имя файла**\n\n' });
    chunk({ reasoning_content: 'Проверю `sample.txt` перед ответом.' });
    await delay(800);
    chunk({
      tool_calls: [
        {
          index: 0,
          id: 'call_demo',
          type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) },
        },
      ],
    });
    chunk({}, 'tool_calls');
  } else {
    chunk({ content: '**Поток** ' });
    if (turns > 2) {
      return;
    }
    await delay(700);
    chunk({ content: '**проверен**. Привет из Pi!' });
    chunk({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const reservation = createServer().listen(0, '127.0.0.1');
await once(reservation, 'listening');
const port = reservation.address().port;
reservation.close();
const endpoint = `http://127.0.0.1:${port}`;
const app = spawn(exe, [], {
  cwd: base,
  env: {
    ...process.env,
    ...gitEnv,
    PI_OFFLINE: '1',
    AXIOM_TEST_BEARER: key,
    CODEGRAPH_TELEMETRY: '0',
    CODEGRAPH_DIR: '.codegraph',
    npm_config_ignore_scripts: 'true',
    npm_config_cache: join(base, 'npm-cache'),
    AXIOM2_DATA_DIR: data,
    PI_CODING_AGENT_DIR: terminal,
    PI_CODING_AGENT_SESSION_DIR: outside,
    WEBVIEW2_USER_DATA_FOLDER: join(base, 'wv2'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
  },
  stdio: 'ignore',
});
let browser, page, afterExit;
const issues = [];
try {
  for (let i = 0; i < 100 && !browser; i++) {
    if (app.exitCode != null) throw Error(`App exited ${app.exitCode}`);
    try {
      if ((await fetch(endpoint + '/json/version')).ok)
        browser = await chromium.connectOverCDP(endpoint, { timeout: 3000 });
    } catch {
      await delay(150);
    }
  }
  if (!browser) throw Error('WebView2 unavailable');
  const ctx = browser.contexts()[0];
  page = ctx.pages()[0] || (await ctx.waitForEvent('page', { timeout: 5000 }));
  page.setDefaultTimeout(10500);
  page.on('pageerror', (e) => issues.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const message = msg.text().slice(0, 320);
      if (/loading the font|failed to decode downloaded font/i.test(message)) issues.push(message);
      console.log('WebView:', message);
    }
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const text = (s) => page.getByText(s, { exact: true });
  async function checkFont(selector, family, weight, sample) {
    const result = await page
      .locator(selector)
      .first()
      .evaluate(async (el, sample) => {
        const css = getComputedStyle(el);
        const faces = await document.fonts.load(
          `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`,
          sample,
        );
        return { family: faces[0]?.family, weight: css.fontWeight };
      }, sample);
    assert.deepEqual(result, { family, weight }, `WebView2 font: ${selector}`);
  }
  await text('С чего начнём?').waitFor();
  await checkFont('.brand span', 'Unbounded Variable', '650', 'Axiom');
  await checkFont('h1', 'Unbounded Variable', '500', 'Начнём');
  await checkFont('.intro p', 'IBM Plex Sans Variable', '450', 'Проект');
  await checkFont('h1', 'Unbounded Variable', '500', '₴'); // Small cyrillic-ext subset, also served locally.
  if (existsSync(join(exe, '../pi/pi.exe'))) await text('Встроенный Pi').waitFor();
  await page.screenshot({ path: screenshot('welcome') });
  await button('Расширения').click();
  await text('Установленные · 0').waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /terminal-only-test/);
  const source = page.getByLabel('Источник пакета');
  const install = button('Установить');
  await source.fill('pi install npm:@scope/test@1.2.3');
  await text('npm:@scope/test@1.2.3').waitFor();
  await source.fill('https://github.com/Nutlope/hallmark');
  await text('git:github.com/Nutlope/hallmark').waitFor();
  assert.ok(await install.isEnabled());
  await page.screenshot({ path: screenshot('package-url') });
  await source.fill('pi install npm:test && echo bad');
  await page.getByRole('alert').waitFor();
  assert.ok(await install.isDisabled());
  await source.fill('pi install npm:test\npi install npm:other');
  assert.ok(await install.isDisabled());
  await checkMcp({ page, button, text, profile, base, baseUrl, screenshot });
  await button('Закрыть настройки').click();
  await page.keyboard.press('Control+Comma');
  await button('Сбросить шрифты').waitFor();
  await page.screenshot({ path: screenshot('fonts') });
  await page.getByLabel('Заголовки', { exact: true }).selectOption({ label: 'Inter' });
  await page.getByLabel('Размер: Сообщения', { exact: true }).selectOption({ label: '18 px' });
  await page.evaluate(
    ({ project, runtime }) => {
      localStorage.setItem('recent', JSON.stringify(['C:\\terminal-only-folder']));
      localStorage.setItem('recent:axiom', JSON.stringify([project]));
      localStorage.setItem('runtime', runtime);
    },
    { project, runtime },
  );
  await page.reload();
  await text(runtime === 'bundled' ? 'Встроенный Pi' : 'Системный Pi').waitFor();
  await checkFont('h1', 'Inter Variable', '500', 'Начнём');
  await page.keyboard.press('Control+Comma');
  const chatSize = page.getByLabel('Размер: Сообщения', { exact: true });
  assert.equal(await chatSize.inputValue(), '18');
  await button('Сбросить шрифты').click();
  assert.equal(await chatSize.inputValue(), '15');
  await button('Закрыть настройки').click();
  await checkFont('h1', 'Unbounded Variable', '500', 'Начнём');
  await button('Подключить модель').click();
  await button('Добавить провайдера').click();
  await page.getByLabel('Название').fill('Локальный тест');
  await page.getByLabel('Base URL').fill(`${baseUrl}/redirect`);
  await page.getByLabel('API-ключ', { exact: true }).fill(key);
  await button('Получить модели').click();
  await page.getByText('HTTP 302', { exact: false }).waitFor();
  assert.equal(redirects, 0);
  await page.getByLabel('Base URL').fill(`${baseUrl}/gateway/v1`);
  await page.getByLabel('API-ключ', { exact: true }).fill('invalid');
  await button('Получить модели').click();
  await page.getByText('HTTP 401', { exact: false }).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /DO NOT DISPLAY/);
  await page.getByLabel('API-ключ', { exact: true }).fill(key);
  await button('Получить модели').click();
  await page.getByLabel('gpt-6.3-astra', { exact: true }).check();
  await button('Параметры модели').click();
  assert.equal(await page.getByLabel('Контекст', { exact: true }).inputValue(), '272000');
  assert.ok(await page.getByLabel('Изображения', { exact: true }).isChecked());
  assert.ok(!(await page.getByLabel('minimal', { exact: true }).isChecked()));
  assert.ok(await page.getByLabel('max', { exact: true }).isChecked());
  await page.getByLabel('Контекст', { exact: true }).fill('200000');
  await button('Взять параметры из каталога').click();
  assert.equal(await page.getByLabel('Контекст', { exact: true }).inputValue(), '272000');
  await page.getByLabel('gpt-6.3-astra', { exact: true }).uncheck();
  await page.getByLabel(model, { exact: true }).check();
  await button('Параметры модели').click();
  await page.getByLabel('Изображения', { exact: true }).check();
  await page.getByLabel('Reasoning', { exact: true }).check();
  await page.getByLabel('xhigh', { exact: true }).check();
  await page.getByLabel('Значение API для xhigh').fill('deep');
  await page.screenshot({ path: screenshot('provider') });
  await button('Сохранить').click();
  await button('Изменить').waitFor();
  assert.ok(!readFileSync(join(profile, 'models.json'), 'utf8').includes(key));
  assert.ok(readFileSync(join(profile, 'auth.json'), 'utf8').includes(key));
  assert.ok(!existsSync(join(terminal, 'models.json')));
  assert.equal(readFileSync(join(terminal, 'auth.json'), 'utf8'), '{}');
  await button('Закрыть настройки').click();
  await button('demo-project').click();
  await text('Pi подключён').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('runtime')), runtime);
  await button('Выбрать модель').click();
  await page.getByRole('dialog').getByText(model, { exact: true }).click();
  await page.locator('.toast').waitFor({ state: 'hidden' });
  await page.screenshot({ path: screenshot('project') });
  const prompt = page.getByLabel('Сообщение', { exact: true });
  const height = () => prompt.evaluate((el) => el.clientHeight);
  const initial = await height();
  await prompt.fill('Строка 1\nСтрока 2');
  assert.ok((await height()) > initial);
  await prompt.fill('Переносы по ширине '.repeat(30));
  assert.ok((await height()) > 2 * initial);
  await prompt.fill('Длинный текст\n'.repeat(100));
  assert.ok(await prompt.evaluate((el) => el.scrollHeight > el.clientHeight));
  await prompt.fill('');
  assert.equal(await height(), initial);
  if (existsSync(demo)) {
    await prompt.fill('/rpc-in');
    await page.locator('.slash-menu').getByText('/rpc-input', { exact: true }).click();
    await prompt.press('Enter');
    await page.getByLabel('Ответ', { exact: true }).fill('Проверка диалога');
    await button('Отправить').last().click();
    await page.getByText('You entered: Проверка диалога', { exact: true }).waitFor();
    await prompt.fill('/rpc-editor');
    await prompt.press('Enter');
    await page.getByRole('dialog').getByLabel('Ответ', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
  }
  await page.getByLabel('Уровень reasoning').selectOption('xhigh');
  await prompt.evaluate((element) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['drop test'], 'dropped.txt'));
    element.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
  });
  await button('Убрать dropped.txt').click();
  await page.locator('input[type=file]').setInputFiles([
    { name: 'data.txt', mimeType: 'text/plain', buffer: Buffer.from('fixture text 271') },
    {
      name: 'sample.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      ),
    },
    { name: 'remove.txt', mimeType: 'text/plain', buffer: Buffer.from('not sent') },
  ]);
  await button('Убрать remove.txt').click();
  await button('Убрать sample.png').waitFor();
  await prompt.fill('Прочитай sample.txt');
  await prompt.press('Enter');
  const thinking = page.getByRole('group', { name: 'Размышления' });
  await thinking.locator('strong').filter({ hasText: 'Сверяю имя файла' }).waitFor();
  await thinking.locator('code').filter({ hasText: 'sample.txt' }).waitFor();
  assert.equal(turns, 1);
  const footer = page.locator('.footnote');
  await footer.getByText('Сейчас · 130 ток.').waitFor();
  await page.locator('.partial strong').filter({ hasText: 'Поток' }).waitFor();
  await page.locator('.md strong').filter({ hasText: 'проверен' }).waitFor();
  await button('Остановить').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.answer:not(.reasoning) .md').count(), 1);
  await page.locator('.user img').waitFor();
  assert.deepEqual(issues, []);
  assert.equal(await page.locator('.reasoning').count(), 1);
  await footer.getByText('За чат · 260 ток.').waitFor();
  await footer.getByText('Запрос · 130 ток.').waitFor();
  await footer.getByText('Выход 20 (из них на размышления 6)').waitFor();
  assert.equal(await page.locator('.history .tokens').count(), 0);
  await page.locator('.fold-head').filter({ hasText: 'read' }).first().click();
  await page.getByText('Axiom2 sample', { exact: false }).first().waitFor();
  await checkFont('.answer:not(.reasoning) .md p', 'IBM Plex Sans Variable', '400', 'Привет');
  await checkFont('#prompt', 'IBM Plex Sans Variable', '400', 'Сообщение');
  await checkFont('.output pre', 'IBM Plex Mono', '400', 'Файл');
  await page.screenshot({ path: screenshot('chat') });
  await page.locator('button.chat').filter({ hasText: 'Прочитай sample.txt' }).waitFor();
  await prompt.fill('Сохрани черновик');
  await button('Расширения').click();
  const pkg = `git:github.com/${slug}`;
  await source.fill(`npx skills add ${slug} -g`);
  await text(pkg).waitFor();
  await install.click();
  await text('Пакет установлен').waitFor({ timeout: 90000 });
  assert.ok(JSON.parse(readFileSync(join(profile, 'settings.json'), 'utf8')).packages.includes(pkg));
  const command = button(`/skill:${skill}`);
  await command.waitFor();
  await page.screenshot({ path: screenshot('package-installed') });
  await source.fill('https://github.com/' + slug.toLowerCase());
  await page.getByText('Уже установлен', { exact: false }).waitFor();
  assert.ok(await install.isDisabled());
  await command.click();
  assert.equal(await prompt.inputValue(), `/skill:${skill} Сохрани черновик`);
  assert.equal(await prompt.evaluate((el) => el === document.activeElement), true);
  assert.equal(turns, 2);
  await prompt.press('Enter');
  await page.locator('.partial').filter({ hasText: 'Поток' }).waitFor();
  const skillMessage = page.locator('.user').filter({ hasText: 'Сохрани черновик' });
  await skillMessage.getByText(`/skill:${skill}`, { exact: true }).waitFor();
  assert.doesNotMatch(await skillMessage.textContent(), /Test only|SKILL\.md|<skill/);
  await page.screenshot({ path: screenshot('skill-message') });
  const queued = `/skill:${skill} На потом`;
  await prompt.fill(queued);
  await prompt.press('Enter');
  await text(`В очереди: 1 · ${queued}`).waitFor();
  await page.keyboard.press('Escape');
  await button('Остановить').waitFor({ state: 'hidden' });
  assert.equal(await prompt.inputValue(), queued);
  await prompt.fill('');
  await button('Расширения').click();
  await button('Удалить').click();
  await text('Пакет удалён').waitFor({ timeout: 30000 });
  await text('Установленные · 0').waitFor();
  assert.ok(!existsSync(join(profile, 'git/github.com', slug)));
  await button('Закрыть настройки').click();
  await page.locator('.md strong').filter({ hasText: 'проверен' }).waitFor();
  await button('Провайдеры').click();
  await button('Изменить').click();
  assert.equal(await page.getByLabel('API-ключ', { exact: true }).inputValue(), '');
  await page.getByLabel('Название').fill('Проверено');
  await button('Получить модели').click();
  await text('Сервер вернул моделей: 2').waitFor();
  await button('Сохранить').click();
  await text('Проверено').waitFor();
  await button('Закрыть настройки').click();
  await text('Pi подключён').waitFor();
  await page.locator('.md strong').filter({ hasText: 'проверен' }).waitFor();
  // A new chat no longer clears the previous session. The extension's veto
  // is exercised on actual deletion by checkHistory, not on navigation.
  await page.locator('button.new').click();
  await text('Над чем поработаем?').waitFor();
  await text('Pi подключён').waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  await page.locator('button.chat').filter({ hasText: 'Прочитай sample.txt' }).click();
  await page.locator('.md strong').filter({ hasText: 'проверен' }).waitFor();
  await thinking.locator('strong').filter({ hasText: 'Сверяю имя файла' }).waitFor();
  await skillMessage.getByText(`/skill:${skill}`, { exact: true }).waitFor();
  assert.doesNotMatch(await skillMessage.textContent(), /Test only|SKILL\.md|<skill/);
  await button('Провайдеры').click();
  await button('Дублировать без ключа').click();
  assert.equal(await page.getByLabel('API-ключ', { exact: true }).inputValue(), '');
  await page.getByLabel('ID модели', { exact: true }).fill('manual');
  await button('Добавить ID').click();
  await button('Сохранить').click();
  await text('Проверено · копия').waitFor();
  await button('Закрыть настройки').click();
  await text('Pi подключён').waitFor();
  await button('Выбрать модель').click();
  await page.getByRole('dialog').getByText('manual', { exact: true }).waitFor();
  assert.equal(await page.getByRole('dialog').getByText(model, { exact: true }).count(), 2);
  await page.keyboard.press('Escape');
  assert.equal(turns, 3);
  if (withGraph) {
    await checkCodeGraph({ page, button, text, project, prompt, screenshot });
    assert.equal(turns, 5);
    assert.deepEqual(issues, []);
    console.log('OK · real CodeGraph detection, connection, init, sync, actual MCP call through Pi');
  }
  const afterSwitch = withTerminal
    ? await testTerminal({ page, button, text, prompt, project, profile, runtime, screenshot })
    : undefined;
  assert.equal(turns, withGraph ? 5 : 3);
  assert.ok(!existsSync(outside));
  assert.ok(readdirSync(join(profile, 'sessions'), { recursive: true }).some((f) => f.endsWith('.jsonl')));
  await page.keyboard.press('Control+Comma');
  await button('Общий с терминалом').click();
  await button('Сменить профиль').click();
  await text(terminal).waitFor();
  await afterSwitch?.();
  await page.getByRole('dialog').getByRole('button', { name: 'Расширения' }).click();
  await text('npm:terminal-only-test').waitFor();
  await page.getByRole('dialog').getByRole('button', { name: 'Провайдеры' }).click();
  await text('Свой сервер или локальная модель').waitFor();
  await button('Закрыть настройки').click();
  await text('С чего начнём?').waitFor();
  assert.equal(await page.locator('.md, button.chat').count(), 0);
  const afterReload = withTerminal
    ? await leaveTerminal({ page, button, base, expectedProfile: terminal, reason: 'reload' })
    : undefined;
  await page.reload();
  await button('terminal-only-folder').waitFor();
  await afterReload?.();
  assert.equal(await button('demo-project').count(), 0);
  await page.keyboard.press('Control+Comma');
  await button('Профиль Axiom2').click();
  await button('Сменить профиль').click();
  await text(profile).waitFor();
  await button('Закрыть настройки').click();
  assert.equal(await button('terminal-only-folder').count(), 0);
  if (withTerminal) {
    await button('Терминал').click();
    await page.locator('.xterm-rows').filter({ hasText: '>' }).waitFor();
  }
  await button('demo-project').click();
  await text('Pi подключён').waitFor();
  await page.locator('button.chat').filter({ hasText: 'Прочитай sample.txt' }).waitFor();
  if (withTerminal) {
    await button('Открыть здесь').click();
    const tabs = page.locator('.surface .xterm-rows');
    await tabs.nth(1).filter({ hasText: 'demo-project' }).waitFor();
    assert.doesNotMatch(await tabs.first().textContent(), /demo-project/);
    await button('Закрыть терминал 2').click();
    await button('Закрыть терминал 1').click();
    await tabs.waitFor({ state: 'detached' });
    console.log(
      'OK · opening a project leaves HOME tab intact, new tab uses project; closing last tab unloads xterm',
    );
  }
  assert.equal(readFileSync(join(terminal, 'settings.json'), 'utf8'), terminalSettings);
  assert.equal(readFileSync(join(terminal, 'mcp.json'), 'utf8'), terminalMcp);
  assert.deepEqual(readdirSync(terminal).sort(), ['auth.json', 'mcp.json', 'settings.json']);
  await parallel.check({ page, button, text, base, prompt, screenshot, model, extension: existsSync(demo) });
  await checkHistory({
    page,
    button,
    text,
    profile,
    project,
    base,
    prompt,
    screenshot,
    extension: existsSync(demo),
  });
  assert.equal(turns, withGraph ? 5 : 3);
  if (withTerminal)
    afterExit = await leaveTerminal({
      page,
      button,
      base,
      expectedDir: project,
      expectedProfile: profile,
      reason: 'exit',
    });
  assert.deepEqual(issues, []);
  console.log(
    `OK · ${runtime} · profile isolation + switching, package preview + Git install + skill + remove, fonts, provider edit + resume, redirects, 401, stream, tools, session, abort${existsSync(demo) ? ', extension UI' : ''}`,
  );
} catch (e) {
  if (page) {
    await page.screenshot({ path: screenshot('failure') }).catch(() => {});
    console.error(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(0, 950),
    );
  }
  console.error(issues);
  throw e;
} finally {
  await browser?.close().catch(() => {});
  if (app.exitCode == null) {
    try {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', `(Get-Process -Id ${app.pid}).CloseMainWindow()`],
        { stdio: 'ignore', timeout: 4500 },
      );
    } catch {}
    for (let i = 0; i < 60 && app.exitCode == null; i++) await delay(100);
    if (app.exitCode == null) app.kill();
  }
  server.closeAllConnections();
  server.close();
  await delay(250);
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  await afterExit?.();
}
