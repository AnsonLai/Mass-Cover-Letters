function cloneJsonValue(value) {
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

function cloneDraftValue(value) {
  if (value == null || typeof value !== 'object') return value;
  if (typeof globalThis.structuredClone === 'function') {
    return globalThis.structuredClone(value);
  }
  return { ...value };
}

const DB_NAME = 'cover-letter-ai-store';
const DB_VERSION = 1;
const BLOBS_STORE = 'blobs';
const JSON_STORE = 'json';

// A check compares a stored value, or one of its fields, or runs `test` on it.
function checkPasses(value, check) {
  if (check.test) return check.test(value ?? null);
  return (check.field ? value?.[check.field] ?? null : value ?? null) === check.expected;
}

function conflictError(check) {
  const error = new Error('Saved data changed in another tab. Export any open edits through the editor’s File menu, then reload this page.');
  error.name = 'ConflictError';
  error.reason = check.reason;
  return error;
}

function createMemoryStore() {
  const blobMap = new Map();
  const jsonMap = new Map();

  return {
    isPersistent: false,
    async readRecords({ blobs = [], json = [] }) {
      return {
        blobs: Object.fromEntries(blobs.map(key => [key, cloneDraftValue(blobMap.get(key) ?? null)])),
        json: Object.fromEntries(json.map(key => [key, cloneJsonValue(jsonMap.get(key) ?? null)]))
      };
    },
    async atomicUpdate({ checks = [], blobs = [], json = [], remove = [], increment = [], clear = false }) {
      for (const check of checks) {
        const values = check.store === 'blobs' ? blobMap : jsonMap;
        if (!checkPasses(values.get(check.key), check)) throw conflictError(check);
      }
      // Clone and validate everything before publishing any of the changes.
      const nextBlobs = clear ? new Map() : new Map(blobMap);
      const nextJson = clear ? new Map() : new Map(jsonMap);
      for (const key of remove) { nextBlobs.delete(key); nextJson.delete(key); }
      for (const [key, value] of blobs) nextBlobs.set(key, cloneDraftValue(value));
      for (const [key, value] of json) nextJson.set(key, cloneJsonValue(value));
      const versions = {};
      for (const key of increment) {
        const value = jsonMap.get(key);
        versions[key] = (Number.isSafeInteger(value) && value >= 0 ? value : 0) + 1;
        nextJson.set(key, versions[key]);
      }
      blobMap.clear();
      jsonMap.clear();
      for (const [key, value] of nextBlobs) blobMap.set(key, value);
      for (const [key, value] of nextJson) jsonMap.set(key, value);
      return versions;
    },
    close() {},
    async putBlob(key, blob) {
      blobMap.set(String(key), blob);
    },
    async getBlob(key) {
      return blobMap.get(String(key)) || null;
    },
    async putDraft(key, record) {
      blobMap.set(String(key), cloneDraftValue(record));
    },
    async getDraft(key) {
      const record = blobMap.get(String(key));
      return record == null ? null : cloneDraftValue(record);
    },
    async putJson(key, value) {
      jsonMap.set(String(key), cloneJsonValue(value));
    },
    async getJson(key) {
      const value = jsonMap.get(String(key));
      return value == null ? null : cloneJsonValue(value);
    },
    async remove(key) {
      const normalized = String(key);
      blobMap.delete(normalized);
      jsonMap.delete(normalized);
    }
  };
}

function requestAsPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

function transactionAsPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
  });
}

async function openIndexedDb(name = DB_NAME) {
  const indexedDb = globalThis.indexedDB;
  if (!indexedDb) {
    throw new Error('IndexedDB is unavailable');
  }

  const openRequest = indexedDb.open(name, DB_VERSION);
  openRequest.onupgradeneeded = () => {
    const db = openRequest.result;
    if (!db.objectStoreNames.contains(BLOBS_STORE)) {
      db.createObjectStore(BLOBS_STORE);
    }
    if (!db.objectStoreNames.contains(JSON_STORE)) {
      db.createObjectStore(JSON_STORE);
    }
  };

  return requestAsPromise(openRequest);
}

function runStoreRequest(db, storeName, mode, operation) {
  const tx = db.transaction([storeName], mode);
  const store = tx.objectStore(storeName);
  const request = operation(store);
  return Promise.all([
    requestAsPromise(request),
    transactionAsPromise(tx)
  ]).then(([result]) => result);
}

function runRemoveRequest(db, key) {
  const tx = db.transaction([BLOBS_STORE, JSON_STORE], 'readwrite');
  tx.objectStore(BLOBS_STORE).delete(key);
  tx.objectStore(JSON_STORE).delete(key);
  return transactionAsPromise(tx);
}

function createIndexedDbStore(db) {
  return {
    isPersistent: true,
    async readRecords({ blobs = [], json = [] }) {
      const tx = db.transaction([BLOBS_STORE, JSON_STORE], 'readonly');
      const completed = transactionAsPromise(tx);
      const read = (store, keys) => Promise.all(keys.map(async key => [
        key, await requestAsPromise(tx.objectStore(store).get(key)) ?? null
      ])).then(Object.fromEntries);
      const [blobValues, jsonValues] = await Promise.all([
        read(BLOBS_STORE, blobs), read(JSON_STORE, json), completed
      ]);
      return { blobs: blobValues, json: jsonValues };
    },
    async atomicUpdate({ checks = [], blobs = [], json = [], remove = [], increment = [], clear = false }) {
      const tx = db.transaction([BLOBS_STORE, JSON_STORE], 'readwrite');
      const completed = transactionAsPromise(tx);
      const versions = {};
      let failure;
      // Queue writes from an IndexedDB callback so the transaction stays active.
      const requests = [
        ...checks.map(check => tx.objectStore(check.store === 'blobs' ? BLOBS_STORE : JSON_STORE).get(check.key)),
        ...increment.map(key => tx.objectStore(JSON_STORE).get(key))
      ];
      const write = () => {
        try {
          checks.forEach((check, index) => {
            if (!checkPasses(requests[index].result, check)) throw conflictError(check);
          });
          if (clear) {
            tx.objectStore(BLOBS_STORE).clear();
            tx.objectStore(JSON_STORE).clear();
          }
          for (const key of remove) {
            tx.objectStore(BLOBS_STORE).delete(key);
            tx.objectStore(JSON_STORE).delete(key);
          }
          for (const [key, value] of blobs) tx.objectStore(BLOBS_STORE).put(value, key);
          for (const [key, value] of json) tx.objectStore(JSON_STORE).put(value, key);
          increment.forEach((key, index) => {
            const value = requests[checks.length + index].result;
            versions[key] = (Number.isSafeInteger(value) && value >= 0 ? value : 0) + 1;
            tx.objectStore(JSON_STORE).put(versions[key], key);
          });
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      if (requests.length) requests.at(-1).onsuccess = write;
      else write();
      try { await completed; }
      catch (error) { throw failure || error; }
      return versions;
    },
    close() { db.close(); },
    async putBlob(key, blob) {
      await runStoreRequest(db, BLOBS_STORE, 'readwrite', store => store.put(blob, String(key)));
    },
    async getBlob(key) {
      const result = await runStoreRequest(db, BLOBS_STORE, 'readonly', store => store.get(String(key)));
      return result ?? null;
    },
    async putDraft(key, record) {
      await runStoreRequest(db, BLOBS_STORE, 'readwrite', store => store.put(cloneDraftValue(record), String(key)));
    },
    async getDraft(key) {
      const result = await runStoreRequest(db, BLOBS_STORE, 'readonly', store => store.get(String(key)));
      return result == null ? null : cloneDraftValue(result);
    },
    async putJson(key, value) {
      await runStoreRequest(db, JSON_STORE, 'readwrite', store => store.put(cloneJsonValue(value), String(key)));
    },
    async getJson(key) {
      const result = await runStoreRequest(db, JSON_STORE, 'readonly', store => store.get(String(key)));
      return result == null ? null : cloneJsonValue(result);
    },
    async remove(key) {
      await runRemoveRequest(db, String(key));
    }
  };
}

export async function createDocumentStore({ name = DB_NAME } = {}) {
  if (typeof indexedDB === 'undefined') {
    return createMemoryStore();
  }

  try {
    const db = await openIndexedDb(name);
    return createIndexedDbStore(db);
  } catch (error) {
    console.warn('[CoverLetter AI] Falling back to in-memory document store:', error?.message || String(error));
    return createMemoryStore();
  }
}
