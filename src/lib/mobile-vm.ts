import type { Runtimes } from './types.ts';

const stages: Record<string, string> = {
  extract: 'Распаковка образа',
  boot: 'Запуск Alpine Linux',
  disk: 'Подготовка диска',
  alpine: 'Установка Alpine Linux',
  apk: 'Системные пакеты',
  npm: 'Установка Pi',
  verify: 'Проверка Pi',
  profile: 'Подключение профиля',
};

export const mib = (bytes: number) => `${(bytes / 1048576).toFixed(1).replace('.', ',')} МиБ`;

export function vmState(r: Runtimes) {
  const stage = r.status ?? '';
  const error = !r.bundled && !r.starting ? stage : '';
  const title = r.stopping ? 'Остановка Linux' : r.bundled ? 'Готов к работе' : r.starting
    ? stages[stage] ?? stage : error ? 'Не удалось запустить Pi' : r.image === 'partial'
      ? 'Установка прервана' : r.image === 'installed' ? 'Выключен' : 'Не установлен';
  const total = r.total ?? 0;
  const done = Math.min(total, r.done ?? 0);
  const measured = !!r.starting && !r.stopping && total > 0;
  // Per-stage counts only. There is no reliable byte total for the whole install.
  const percent = measured ? Math.floor((done / total) * 100) : undefined;
  const count = measured ? stage === 'extract' ? `${mib(done)} из ${mib(total)}` : `${done} из ${total} пакетов` : '';
  return { title, error, percent, count };
}
