// Only touch the isolated desktop-test profile. The real session is created by the local model fixture.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export async function checkHistory({
  page,
  button,
  text,
  profile,
  project,
  base,
  prompt,
  screenshot,
  extension,
}) {
  const root = join(profile, 'sessions');
  const original = readdirSync(root, { recursive: true })
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => join(root, f))
    .find((f) => readFileSync(f, 'utf8').includes('Прочитай sample.txt'));
  assert.ok(original);
  const header = JSON.parse(readFileSync(original, 'utf8').split('\n')[0]);
  assert.equal(header.cwd, project);
  const id = randomUUID();
  const extra = join(dirname(original), `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  writeFileSync(
    extra,
    [
      { ...header, id },
      { type: 'session_info', name: 'Отдельный чат' },
    ]
      .map((o) => JSON.stringify(o))
      .join('\n') + '\n',
  );
  const other = join(base, 'old-project');
  mkdirSync(other);
  const marker = join(other, 'keep.txt');
  writeFileSync(marker, 'Do not delete');
  const recent = () => page.evaluate(() => JSON.parse(localStorage.getItem('recent:axiom')));
  async function reopen(paths) {
    if (paths)
      await page.evaluate((paths) => localStorage.setItem('recent:axiom', JSON.stringify(paths)), paths);
    await page.reload();
    await button('demo-project').click();
    await text('Pi подключён').waitFor();
  }
  await reopen([project, other]);
  const open = page.locator('button.chat').filter({ hasText: 'Прочитай sample.txt' });
  const remove = button('Действия проекта: demo-project');
  const deleteOpen = button('Удалить чат: Прочитай sample.txt');
  const deleteOther = button('Удалить чат: Отдельный чат');
  await button('Действия проекта: old-project').click();
  await button('Убрать проект из списка').click();
  await button('Убрать из списка').click();
  await button('old-project').waitFor({ state: 'detached' });
  assert.deepEqual(await recent(), [project]);
  assert.equal(readFileSync(marker, 'utf8'), 'Do not delete');
  await prompt.fill('Только черновик');
  await button('Удалить черновик: Черновик').click();
  await button('Удалить черновик').click();
  assert.equal(await prompt.inputValue(), '');
  await open.click();
  await page.locator('.md strong').filter({ hasText: 'проверен' }).waitFor();
  await prompt.fill('Не трогать текущий чат');
  await page.screenshot({ path: screenshot('sidebar-017') });
  await deleteOther.click();
  await page.keyboard.press('Escape');
  assert.ok(existsSync(extra));
  await deleteOther.click();
  appendFileSync(extra, '\n'); // another client changed this session while the dialog was open
  await button('Удалить чат').click();
  await page.getByText('Чат изменился.', { exact: false }).waitFor();
  assert.ok(existsSync(extra));
  await button('Закрыть ошибку').click();
  await deleteOther.click();
  await button('Удалить чат').click();
  await deleteOther.waitFor({ state: 'detached' });
  assert.ok(!existsSync(extra) && existsSync(original));
  assert.equal(await prompt.inputValue(), 'Не трогать текущий чат');
  await page.keyboard.press('Control+k');
  await page.getByLabel('Поиск чатов', { exact: true }).fill('Прочитай');
  await page.locator('button.folder.active').click({ button: 'right' });
  await button('Убрать проект из списка').click();
  await page.getByText('Неотправленный черновик будет потерян.').waitFor();
  await page.screenshot({ path: screenshot('remove-project') });
  await button('Отмена').click();
  assert.equal(await prompt.inputValue(), 'Не трогать текущий чат');
  await remove.click();
  await button('Убрать проект из списка').click();
  await button('Убрать из списка').click();
  await text('С чего начнём?').waitFor();
  assert.deepEqual(await recent(), []);
  assert.ok(existsSync(original));
  assert.equal(readFileSync(join(project, 'sample.txt'), 'utf8'), 'Axiom2 sample');
  await page.reload();
  await text('С чего начнём?').waitFor();
  assert.equal(await button('demo-project').count(), 0);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('recent'))), [
    'C:\\terminal-only-folder',
  ]);
  await reopen([project]);
  await open.click();
  await page.locator('.md strong').filter({ hasText: 'проверен' }).waitFor();
  if (extension) {
    await deleteOpen.click();
    await button('Удалить чат').click();
    await page
      .getByRole('dialog', { name: 'Запрос расширения' })
      .getByRole('button', { name: 'Отмена' })
      .click();
    await text('Pi подключён').waitFor();
    assert.ok(existsSync(original));
  }
  await open.press('Delete');
  await page.screenshot({ path: screenshot('delete-chat') });
  await button('Удалить чат').click();
  if (extension) await button('Подтвердить').click();
  await text('Чат удалён').waitFor();
  await text('Над чем поработаем?').waitFor();
  assert.ok(!existsSync(original));
  assert.equal(await open.count(), 0);
  assert.equal(await prompt.inputValue(), '');
  await reopen();
  assert.equal(await open.count(), 0);
  assert.equal(readFileSync(join(project, 'sample.txt'), 'utf8'), 'Axiom2 sample');
  console.log(
    'OK · active/recent project removal, folder + history preserved, draft, stale/delete inactive, extension veto, delete active + reload',
  );
}
