export const stores = ['archives', 'reviews', 'entries', 'collections', 'settings', 'outbox', 'receipts', 'remote'];
export const DB_VERSION = 3;
let connection;

export function openDatabase() {
  connection ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('omnilist', DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of stores) {
        const store = db.objectStoreNames.contains(name) ? request.transaction.objectStore(name) : db.createObjectStore(name, {keyPath: 'id'});
        if (name === 'entries' && !store.indexNames.contains('identity')) store.createIndex('identity', 'identities', {multiEntry: true});
      }
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        connection = undefined;
      };
      resolve(db);
    };
  }).catch(error => {
    connection = undefined;
    throw error;
  });
  return connection;
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function transaction(names, mode, work) {
  const db = await openDatabase();
  const tx = db.transaction(names, mode, mode === 'readwrite' ? {durability: 'strict'} : {});
  const done = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new Error('Local transaction aborted'));
  });
  done.catch(() => {});
  const handle = name => {
    const store = tx.objectStore(name);
    return {
      get: key => result(store.get(key)),
      all: () => result(store.getAll()),
      prefixed: prefix => result(store.getAll(IDBKeyRange.bound(prefix,prefix+'\uffff'))),
      byIdentity: key => result(store.index('identity').getAll(key)),
      put: value => result(store.put(value)),
      delete: key => result(store.delete(key)),
    };
  };
  try {
    const value = await work(handle);
    await done;
    return value;
  } catch (error) {
    try { tx.abort(); } catch { /* Transaction already ended. */ }
    throw error;
  }
}

export const get = (name, id) => transaction([name], 'readonly', store => store(name).get(id));
export const all = name => transaction([name], 'readonly', store => store(name).all());
export const put = (name, value) => transaction([name], 'readwrite', store => store(name).put(value));
