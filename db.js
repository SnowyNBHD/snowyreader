// Tiny IndexedDB wrapper: "docs" (saved texts) and "kv" (settings, draft, last doc).
const DB_NAME = 'snowyreader';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const docs = {
  all: () => run('docs', 'readonly', (s) => s.getAll()),
  get: (id) => run('docs', 'readonly', (s) => s.get(id)),
  put: (doc) => run('docs', 'readwrite', (s) => s.put(doc)),
  remove: (id) => run('docs', 'readwrite', (s) => s.delete(id)),
};

export const kv = {
  get: (key) => run('kv', 'readonly', (s) => s.get(key)),
  set: (key, value) => run('kv', 'readwrite', (s) => s.put(value, key)),
  remove: (key) => run('kv', 'readwrite', (s) => s.delete(key)),
};

// Ask the browser not to evict our data under storage pressure.
export function requestPersistence() {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}
