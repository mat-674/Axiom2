import type { Cache } from './device-sync.ts';

// Content-addressed *filtered rows* only. No project names, paths, prompts in
// progress, capabilities or unverified offline index. Reads always go through
// SyncReader's SHA-256 check against a fresh manifest from the selected peer.
const storeName = 'history';
const limit = 96;
let db: Promise<IDBDatabase> | undefined;
function database() {
  return (db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('axiom-device-cache', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(storeName, { keyPath: 'key' });
      store.createIndex('time', 'time');
      store.createIndex('peer', 'peer');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => reject(Error('Нет локального кеша'));
  }));
}

export function historyCache(peer: string): Cache {
  return {
    async get(hash) {
      const conn = await database();
      return new Promise<string | undefined>((resolve) => {
        const request = conn
          .transaction(storeName)
          .objectStore(storeName)
          .get(peer + ':' + hash);
        request.onsuccess = () => resolve(request.result?.data);
        request.onerror = () => resolve(undefined);
      });
    },
    put(hash, data) {
      void database()
        .then((conn) => {
          const store = conn.transaction(storeName, 'readwrite').objectStore(storeName);
          store.put({ key: peer + ':' + hash, data, time: Date.now(), peer });
          const count = store.count();
          count.onsuccess = () => {
            let extra = count.result - limit;
            if (extra <= 0) return;
            const oldest = store.index('time').openKeyCursor();
            oldest.onsuccess = () => {
              const cursor = oldest.result;
              if (!cursor) return;
              store.delete(cursor.primaryKey);
              if (--extra > 0) cursor.continue();
            };
          };
        })
        .catch(() => {});
    },
  };
}

// Keep disconnected peers until they reconnect and report their grant. A
// local forget or a confirmed downgrade purges even unselected conversations.
export function pruneHistory(keep: Set<string>) {
  void database()
    .then((conn) => {
      const store = conn.transaction(storeName, 'readwrite').objectStore(storeName);
      const request = store.index('peer').openKeyCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (!keep.has(String(cursor.key))) store.delete(cursor.primaryKey);
        cursor.continue();
      };
    })
    .catch(() => {});
}
