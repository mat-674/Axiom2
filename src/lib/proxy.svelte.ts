import { invoke } from '@tauri-apps/api/core';
import { errorText } from './types.ts';
import { ws } from './workspace.svelte.ts';

type Status = {
  running: boolean;
  configured: boolean;
  port?: number;
  url?: string;
  models?: string[];
  available?: string[];
  warning?: string;
};
type Login = { url: string; code?: string };
const control = <T,>(op: string, args = {}) => invoke<T>('proxy_control', { action: { op, ...args } });

// One owner per WebView. Leaving Settings doesn't cancel an OAuth handoff,
// forget an in-flight save, or start a competing status request on remount.
class ProxyController {
  status = $state.raw<Status>();
  login = $state.raw<Login>();
  pending = $state('');
  note = $state('');
  error = $state('');
  private timer = 0;
  private panel = false;
  private polling = false;
  private initialized = false;
  private watching = false;

  init() {
    this.watching = true;
    if (!this.initialized) {
      this.initialized = true;
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) return;
        if (this.login) void this.poll();
        else if (this.panel && !this.pending) {
          this.panel = false;
          void this.refresh('status');
        }
      });
    }
    if (!this.login && !this.pending) void this.run('Проверяем…', () => this.update('status'));
    return () => { this.watching = false; };
  }
  private async run(label: string, task: () => Promise<void>) {
    if (this.pending) return false;
    this.pending = label;
    this.error = this.note = '';
    try {
      await task();
      return true;
    } catch (e) {
      this.error = errorText(e);
      return false;
    } finally {
      this.pending = '';
      if (!this.watching && (this.error || this.note)) ws.notify(this.error || this.note);
    }
  }
  private async update(op: string, force = false, args = {}) {
    const previous = this.status;
    const next = await control<Status>(op, args);
    this.status = next;
    this.error = next.warning ?? '';
    const changed = previous && (previous.port !== next.port || previous.warning ||
      previous.available?.length !== next.available?.length ||
      next.available?.some((id, i) => previous.available?.[i] !== id));
    if (!next.warning && (force || changed)) ws.proxyRevision++;
    if (op === 'status' && force && !next.warning)
      this.note = `Каталог обновлён · моделей: ${next.available?.length ?? 0}`;
  }
  refresh(op: 'start' | 'stop' | 'reset' | 'status') {
    const labels = { start: 'Запускаем…', stop: 'Останавливаем…', reset: 'Сбрасываем…', status: 'Обновляем модели…' };
    return this.run(labels[op], async () => {
      await this.update(op, true);
      if (!this.status?.running) this.panel = false;
    });
  }
  save(name: string, url: string, key: string, models: string[]) {
    return this.run('Сохраняем…', async () => {
      if (!this.status?.running) {
        await this.update('configure', false, { url, key, models });
        this.note = 'Подключение сохранено. Включите модуль для работы в чате.';
        return;
      }
      await control('addProvider', { name, url, key, models });
      // Watcher reload is asynchronous. A successful write is not a failed
      // save if a subsequent catalog fetch times out.
      this.note = `«${name}» добавлен. Обновляем модели…`;
      try {
        const deadline = Date.now() + 3200;
        let remaining: string[];
        do {
          await new Promise((resolve) => setTimeout(resolve, 350));
          await this.update('status');
          const available = new Set(this.status?.available);
          remaining = models.filter((id) => !available.has(id));
        } while (!this.error && remaining.length && Date.now() < deadline);
        this.note = `«${name}» добавлен. ` + (!remaining.length
          ? 'Выберите модель в чате.' : `Пока нет в каталоге: ${remaining.length}. Обновите модели через несколько секунд.`);
      } catch (e) {
        this.note = `«${name}» сохранён. Обновите модели.`;
        this.error = errorText(e);
      }
    });
  }
  openPanel() {
    return this.run('Открываем панель…', async () => {
      const url = await control<string>('panel');
      this.panel = true;
      await invoke('open_web_link', { url });
      this.note = 'Панель открыта в браузере. После изменений обновите модели.';
    });
  }
  signIn(provider: string) {
    return this.run('Начинаем вход…', async () => {
      this.login = await control<Login>('login', { provider });
      this.timer = window.setTimeout(() => this.poll(), 2000);
      await invoke('open_web_link', { url: this.login.url });
    });
  }
  cancel() {
    clearTimeout(this.timer);
    this.login = undefined;
    void this.run('Отмена…', () => control<void>('cancel'));
  }
  private async poll() {
    const session = this.login;
    if (!session || this.polling || document.hidden) return;
    clearTimeout(this.timer);
    this.polling = true;
    try {
      const done = await control<boolean>('poll');
      if (session !== this.login) return;
      if (done) {
        this.login = undefined;
        await this.refresh('status');
        this.note = 'Вход выполнен. ' + this.note;
      } else this.timer = window.setTimeout(() => this.poll(), 2000);
    } catch (e) {
      if (session === this.login) {
        this.login = undefined;
        this.error = errorText(e);
        if (!this.watching) ws.notify(this.error);
      }
    } finally {
      this.polling = false;
    }
  }
}
export const proxy = new ProxyController();
