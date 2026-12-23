// Real Pi workers share one temporary profile. Hold the model responses open
// until the UI has navigated away, so serial execution cannot pass this test.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function parallelFixture() {
  const streams = new Map();
  const requests = new Map();
  function respond(input, res) {
    const user = input.messages.findLast((m) => m.role === 'user');
    const name = JSON.stringify(user ?? {}).match(/parallel-(A1|A2|B1)/)?.[0];
    if (!name) return false;
    const n = (requests.get(name) || 0) + 1;
    requests.set(name, n);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (delta, finish_reason = null) =>
      res.write(
        `data: ${JSON.stringify({
          id: `${name}-${n}`,
          object: 'chat.completion.chunk',
          created: 1,
          model: input.model,
          choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`,
      );
    function end(reason) {
      chunk({}, reason);
      res.end('data: [DONE]\n\n');
    }
    chunk({ role: 'assistant' });
    if (name === 'parallel-A1' && n <= 2) {
      chunk({ reasoning_content: `**Шаг ${n}**\n\nПроверяю файлы.` });
      chunk({
        tool_calls: Array.from({ length: n === 1 ? 1 : 4 }, (_, index) => ({
          index,
          id: `c${n}_${index}`,
          type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: `note${index}.txt` }) },
        })),
      });
      end('tool_calls');
    } else {
      const lines = name === 'parallel-A2' ? '\n\n' + 'Листаю историю.\n\n'.repeat(60) : '';
      chunk({ content: `Ответ ${name}${lines}` });
      streams.set(name, {
        res,
        finish: () => {
          chunk({ content: ' готов' });
          end('stop');
        },
      });
    }
    return true;
  }
  async function check({ page, button, text, base, prompt, screenshot, model, extension }) {
    const a = join(base, 'parallel-one');
    const b = join(base, 'parallel-two');
    mkdirSync(a);
    mkdirSync(b);
    for (let i = 0; i < 4; i++) writeFileSync(join(a, `note${i}.txt`), `result-${i}`);
    await page.evaluate((paths) => localStorage.setItem('recent:axiom', JSON.stringify(paths)), [a, b]);
    await page.clock.install();
    await page.reload();
    const chat = (id) => page.locator(`button.chat[title="parallel-${id}"]`);
    const partial = (id) => page.locator('.partial').filter({ hasText: `Ответ parallel-${id}` });
    const level = page.getByLabel('Уровень reasoning');
    const history = page.locator('.history');
    const send = async (id) => {
      await text('Pi подключён').waitFor();
      await button('Выбрать модель').click();
      // The settings fixture also has a duplicate provider with no key.
      await page.locator(`.results h4:text-is("Проверено") + button[title="${model}"]`).click();
      await level.selectOption(id === 'A1' ? 'xhigh' : 'medium');
      await prompt.fill(`parallel-${id}`);
      await page.waitForFunction(() => document.querySelector('.send:enabled'));
      await prompt.press('Enter');
      await partial(id).waitFor();
    };
    await button('parallel-one').click();
    await send('A1');
    await page.locator('.batch-toggle').filter({ hasText: 'read ×4' }).waitFor();
    assert.equal(await page.locator('.reasoning').count(), 1);
    assert.match(await page.locator('.reasoning').innerText(), /Шаг 2/);
    assert.equal(await page.locator('.fold-head').count(), 0);
    await button('Раскрыть ход работы').click();
    assert.equal(await page.locator('.reasoning').count(), 2);
    assert.equal(await page.locator('.fold-head').count(), 1);
    await page.locator('.batch-toggle').click();
    assert.equal(await page.locator('.fold-head').count(), 5);
    await page.locator('.fold-head').last().click();
    await text('result-3').waitFor();
    await button('Свернуть ход работы').click();
    assert.equal(await page.locator('.reasoning').count(), 1);
    await page.locator('.batch-toggle').click();
    await prompt.fill('Черновик первого');
    await page.locator('input[type="file"]').setInputFiles(join(a, 'note0.txt'));
    await button('Убрать note0.txt').waitFor();
    assert.ok(await page.locator('button.new').isEnabled());
    assert.ok(await button('parallel-two').isEnabled());
    await button('Действия проекта: parallel-one').click();
    assert.ok(await button('Убрать проект из списка').isDisabled());
    await button('Закрыть действия проекта').click();
    await page.keyboard.press('Control+n');
    await send('A2');
    assert.equal(await button('Убрать note0.txt').count(), 0);
    await prompt.fill('В очередь второго');
    await prompt.press('Enter');
    await text('В очереди: 1 · В очередь второго').waitFor();
    await history.evaluate((el) => {
      el.scrollTop = 137;
    });
    await button('К последнему сообщению').waitFor();
    const position = await history.evaluate((el) => el.scrollTop);
    assert.ok(position > 0);
    await button('parallel-two').click();
    await send('B1');
    assert.equal(streams.size, 3);
    await page.clock.fastForward('05:01'); // A running chat must not go to sleep.
    assert.ok([...streams.values()].every(({ res }) => !res.destroyed));
    assert.equal(await page.locator('.tree button.chat [data-state=running]').count(), 3);
    assert.equal(await page.locator('.tree').count(), 2);
    await chat('A1').click();
    await partial('A1').waitFor();
    assert.equal(await prompt.inputValue(), 'Черновик первого');
    assert.equal(await level.inputValue(), 'xhigh');
    await button('Убрать note0.txt').waitFor();
    assert.doesNotMatch(
      await page.locator('.workspace').innerText(),
      /parallel-A2|parallel-B1|В очередь второго/,
    );
    await page.screenshot({ path: screenshot('parallel') });
    await chat('A2').click();
    await partial('A2').waitFor();
    assert.equal(await level.inputValue(), 'medium');
    assert.equal(await history.evaluate((el) => el.scrollTop), position);
    await page.keyboard.press('Escape');
    await button('Остановить').waitFor({ state: 'hidden' });
    assert.equal(await prompt.inputValue(), 'В очередь второго');
    await button('Выбрать модель').click();
    await page.getByRole('dialog').getByText('manual', { exact: true }).click();
    await button('Выбрать модель').getByText('manual', { exact: true }).waitFor();
    for (const id of ['A1', 'B1']) {
      const stream = streams.get(`parallel-${id}`);
      assert.ok(!stream.res.destroyed);
      stream.finish();
      await chat(id).locator('[data-state=done]').waitFor();
    }
    await button('Удалить чат: parallel-B1').waitFor();
    await button('Удалить чат: parallel-A1').waitFor();
    await page.clock.fastForward('05:01'); // Now both completed chats can release Pi.
    await chat('B1').click();
    await text('Ответ parallel-B1 готов').waitFor();
    assert.equal(await prompt.inputValue(), '');
    const reconnecting = await chat('A1').evaluate(async (row) => {
      row.click();
      await Promise.resolve();
      return !!document.querySelector('.status .pending');
    });
    assert.ok(reconnecting, 'idle chat reconnects on demand');
    await text('Ответ parallel-A1 готов').waitFor();
    assert.equal(await level.inputValue(), 'xhigh');
    assert.equal(await prompt.inputValue(), 'Черновик первого');
    await button('Убрать note0.txt').click();
    // Use real right clicks; the document cancels the browser menu, but not
    // the application's own right-click action, exercised in checkHistory.
    await page.evaluate(() =>
      window.addEventListener(
        'contextmenu',
        (e) => {
          window.menuCancelled = e.defaultPrevented;
        },
        { once: true },
      ),
    );
    await prompt.click({ button: 'right' });
    assert.equal(await page.evaluate(() => window.menuCancelled), true);
    if (extension) {
      await prompt.fill('/rpc-input');
      await page.evaluate(() => {
        document
          .querySelector('#prompt')
          .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        document.querySelector('button.chat[title="parallel-B1"]').click();
      });
      await chat('A1').locator('[data-state=waiting]').waitFor();
      assert.equal(await page.getByRole('dialog').count(), 0);
      await chat('A1').click();
      await page.getByLabel('Ответ', { exact: true }).fill('Ответ первому');
      await button('Отправить').last().click();
      await text('You entered: Ответ первому').waitFor();
      // A background chat's vetoable clear must not leave the user locked out of its question.
      await chat('B1').click();
      await button('Удалить чат: parallel-A1').click();
      await button('Удалить чат').click();
      await chat('A1').locator('[data-state=waiting]').waitFor();
      assert.equal(await page.getByRole('dialog').count(), 0);
      await chat('A1').click();
      await button('Отмена').click();
      await text('Ответ parallel-A1 готов').waitFor();
    }
    await page.reload();
    await button('parallel-one').click();
    await chat('A1').click();
    await text('Ответ parallel-A1 готов').waitFor();
    assert.equal(await page.locator('.reasoning').count(), 1);
    await page.locator('.batch-toggle').filter({ hasText: 'read ×4' }).waitFor();
    assert.deepEqual(Object.fromEntries(requests), { 'parallel-A1': 3, 'parallel-A2': 1, 'parallel-B1': 1 });
    console.log(
      'OK · three concurrent streams, two projects, independent drafts/attachments/scroll/queue/abort, idle reconnect, tool batches, history, context menu',
    );
  }
  return { respond, check };
}
