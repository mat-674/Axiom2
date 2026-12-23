export type Wire = { type: string; id?: string; [key: string]: unknown };
type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

// No positional queue: Pi may interleave an extension dialog, responses and session events.
export class RejectedCommand extends Error {}

export class Rpc {
  private next = 0;
  private pending = new Map<string, Pending>();
  private write: (record: Wire) => Promise<void>;
  private closed = false;

  private timeout: number;
  constructor(write: (record: Wire) => Promise<void>, timeout = 30000) {
    this.write = write;
    this.timeout = timeout;
  }

  call<T = void>(type: string, args: Record<string, unknown> = {}, timeout = this.timeout): Promise<T> {
    if (this.closed) return Promise.reject(Error('Pi не подключён'));
    const id = String(++this.next);
    return new Promise<T>((resolve, reject) => {
      const fail = (reason: unknown) => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          reject(Error(String(reason)));
        }
      };
      const timer = setTimeout(() => fail(`Pi не ответил на ${type}`), timeout);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      this.write({ ...args, type, id }).catch(fail);
    });
  }

  reply(id: string, fields: Record<string, unknown>) {
    return this.write({ type: 'extension_ui_response', id, ...fields });
  }

  receive(record: Wire) {
    if (record.type !== 'response' || !record.id) return;
    const req = this.pending.get(record.id);
    if (!req) return;
    clearTimeout(req.timer);
    this.pending.delete(record.id);
    if (record.success) req.resolve(record.data);
    else req.reject(new RejectedCommand(String(record.error || 'Ошибка команды Pi')));
  }

  close() {
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error('Соединение с Pi закрыто'));
    }
    this.pending.clear();
  }
}
