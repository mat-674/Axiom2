// Local-only fixtures for Pi's native MCP support. Neither fixture talks to a real provider.
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

function reply(msg, name) {
  if (msg.id == null) return null;
  const result =
    msg.method === 'initialize'
      ? {
          protocolVersion: msg.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name, version: '1.0.0' },
        }
      : msg.method === 'tools/list'
        ? {
            tools: [
              { name, description: 'Desktop MCP check', inputSchema: { type: 'object', properties: {} } },
            ],
          }
        : {};
  return { jsonrpc: '2.0', id: msg.id, result };
}

export async function httpMcp(req, res) {
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  let body = '';
  for await (const part of req) body += part;
  const result = reply(JSON.parse(body), 'http_lookup');
  if (!result) {
    res.writeHead(202).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
}

export function setupMcp(base, terminal) {
  const script = join(base, 'stdio fixture.mjs');
  writeFileSync(
    script,
    `import {createInterface} from 'node:readline';
import {writeFileSync} from 'node:fs';
writeFileSync(new URL('./fixture-ran',import.meta.url),'yes');
${reply.toString()}
for await(const line of createInterface({input:process.stdin})){
 const result=reply(JSON.parse(line),'stdio_lookup');
 if(result) console.log(JSON.stringify(result));
}`,
  );
  const config = JSON.stringify({
    mcpServers: {
      demo: { command: process.execPath, args: [script], env: { TEST_VALUE: 'mcp-secret-test' } },
      unrelated: { command: 'do-not-start-this-test' },
    },
  });
  writeFileSync(join(terminal, 'mcp.json'), config);
  return config;
}

export async function checkMcp({ page, button, text, profile, base, baseUrl, screenshot }) {
  const contents = () => JSON.parse(readFileSync(join(profile, 'mcp.json'), 'utf8')).mcpServers;
  const check = button('Проверить все');
  const add = button('Добавить сервер');
  const dialog = page.getByRole('dialog');
  await button('MCP-серверы').click();
  await button('Из Pi').click();
  await text('demo').waitFor();
  assert.doesNotMatch(await dialog.innerText(), /mcp-secret-test/);
  assert.ok(!existsSync(join(profile, 'mcp.json')));
  await dialog
    .locator('.card')
    .filter({ hasText: 'demo' })
    .getByRole('button', { name: 'Импортировать' })
    .click();
  await button('Выключить demo').waitFor();
  assert.deepEqual(Object.keys(contents()), ['demo']);
  assert.equal(contents().demo.env.TEST_VALUE, 'mcp-secret-test');
  assert.ok(!existsSync(join(base, 'fixture-ran')));
  await check.click();
  await text('stdio_lookup').waitFor({ timeout: 20000 });
  assert.ok(existsSync(join(base, 'fixture-ran')));
  await page.getByLabel('Доступ модели: demo').selectOption('direct');
  await text('Настройки сервера сохранены.').waitFor();
  assert.equal(contents().demo.exposure, 'direct');
  await button('Выключить demo').click();
  await button('Включить demo').waitFor();
  assert.equal(contents().demo.enabled, false);
  await add.click();
  await button('HTTP').click();
  await page.getByLabel('Имя сервера').fill('web');
  await page.getByLabel('Адрес MCP').fill(baseUrl + '/mcp');
  await page.getByLabel('Переменная окружения для Bearer-токена').fill('AXIOM_TEST_BEARER');
  await add.click();
  await button('Выключить web').waitFor();
  await check.click();
  await text('http_lookup').waitFor({ timeout: 15000 });
  assert.equal(await text('stdio_lookup').count(), 0);
  assert.equal(contents().web.headers.Authorization, 'Bearer ${AXIOM_TEST_BEARER}');
  await button('Включить demo').click();
  await button('Выключить demo').waitFor();
  assert.equal(contents().demo.enabled, true);
  await add.click();
  await button('JSON').click();
  await page.getByLabel('Конфигурация MCP').fill(
    JSON.stringify({
      mcpServers: {
        bad: { command: 'fake', env: { KEY: '!not-a-secret-command' } },
        missing: { command: 'axiom-nonexistent-xyz-14801' },
      },
    }),
  );
  await page.getByLabel('Сервер из JSON').selectOption('bad');
  await add.click();
  await dialog.getByRole('alert').waitFor();
  assert.ok(!contents().bad);
  await page.getByLabel('Сервер из JSON').selectOption('missing');
  await add.click();
  await button('Выключить missing').waitFor();
  await check.click();
  await text('http_lookup').waitFor({ timeout: 15000 });
  await text('stdio_lookup').waitFor();
  await dialog.locator('.failed').first().waitFor();
  await page.screenshot({ path: screenshot('mcp-partial') });
  for (const name of ['missing', 'web', 'demo']) {
    await button('Удалить ' + name).click();
    await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
    await button('Удалить ' + name).waitFor({ state: 'hidden' });
  }
  assert.deepEqual(contents(), {});
  await add.click();
  await page.getByLabel('Имя сервера').fill('local');
  await page.getByLabel('Команда запуска').fill(`"${process.execPath}" "${join(base, 'stdio fixture.mjs')}"`);
  await add.click();
  await button('Выключить local').waitFor();
  assert.deepEqual(contents().local.args, [join(base, 'stdio fixture.mjs')]);
  await button('Удалить local').click();
  await dialog.getByRole('button', { name: 'Удалить', exact: true }).click();
  await button('Удалить local').waitFor({ state: 'hidden' });
  console.log(
    'OK · MCP · selective import, stdio, HTTP, JSON, access mode, enable/disable, partial report, removal',
  );
}

export async function checkCodeGraph({ page, button, text, project, prompt, screenshot }) {
  const db = join(project, '.codegraph', 'codegraph.db');
  const sample = join(project, 'example.ts');
  writeFileSync(sample, `export function makeMcpGreeting(){ return 'CG-verified-314'; }`);
  await prompt.fill('Проверка из открытого проекта');
  await button('MCP и индекс проекта').click();
  const row = page.getByRole('dialog').locator('.card').filter({ hasText: 'CodeGraph' });
  await row.getByRole('button', { name: 'Подключить' }).waitFor();
  await page.screenshot({ path: screenshot('mcp-detected') });
  await row.getByRole('button', { name: 'Подключить' }).click();
  await button('Индексировать проект').waitFor({ timeout: 20000 });
  assert.ok(!existsSync(db));
  await button('Проверить все').click();
  await text('codegraph_explore').waitFor({ timeout: 22000 });
  assert.ok(!existsSync(db));
  await button('Индексировать проект').click();
  await button('Обновить индекс').waitFor({ timeout: 30000 });
  assert.ok(existsSync(db));
  await button('Обновить индекс').click();
  await text('Индекс готов · demo-project').waitFor({ timeout: 25000 });
  await page.screenshot({ path: screenshot('mcp-codegraph') });
  await button('Закрыть настройки').click();
  assert.equal(await prompt.inputValue(), 'Проверка из открытого проекта');
  await prompt.press('Enter');
  await page.locator('.md').filter({ hasText: 'CodeGraph вызван' }).waitFor({ timeout: 38000 });
  await button('Остановить').waitFor({ state: 'hidden' });
  await page.screenshot({ path: screenshot('mcp-call') });
}
