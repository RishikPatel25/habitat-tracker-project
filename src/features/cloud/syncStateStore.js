const DATABASE_NAME = 'ritual-habit-sync-state';
const DATABASE_VERSION = 1;
const ACCOUNT_STORE = 'accounts';
const STATE_VERSION = 1;

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function defaultAccount(userId) {
  return { userId, version: STATE_VERSION, base: null, pending: null, conflicts: [] };
}

function openIndexedDb(indexedDBRef) {
  if (!indexedDBRef || typeof indexedDBRef.open !== 'function') {
    throw new Error('Browser sync storage is unavailable. Cloud sync is paused; local tracker data is preserved.');
  }
  return new Promise((resolve, reject) => {
    let request;
    try { request = indexedDBRef.open(DATABASE_NAME, DATABASE_VERSION); }
    catch { reject(new Error('Browser sync storage could not be opened. Cloud sync is paused; local tracker data is preserved.')); return; }
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(ACCOUNT_STORE)) database.createObjectStore(ACCOUNT_STORE, { keyPath: 'userId' });
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(new Error('Browser sync storage could not be opened. Cloud sync is paused; local tracker data is preserved.'));
    request.onblocked = () => reject(new Error('Browser sync storage is busy in another tab. Cloud sync is paused; local tracker data is preserved.'));
  });
}

function indexedDbBackend(indexedDBRef) {
  let databasePromise;
  const database = () => databasePromise ||= Promise.resolve().then(() => openIndexedDb(indexedDBRef));
  return {
    async getAccount(userId) {
      const db = await database();
      return new Promise((resolve, reject) => {
        let tx;
        try { tx = db.transaction(ACCOUNT_STORE, 'readonly'); }
        catch { reject(new Error('Browser sync storage could not be read. Cloud sync is paused; local tracker data is preserved.')); return; }
        const request = tx.objectStore(ACCOUNT_STORE).get(userId);
        let result = null, requestSucceeded = false, settled = false;
        const fail = (message) => {
          if (settled) return;
          settled = true;
          reject(new Error(message));
        };
        request.onsuccess = () => {
          try {
            result = request.result ? clone(request.result) : null;
            requestSucceeded = true;
          } catch {
            fail('Browser sync storage could not be read. Cloud sync is paused; local tracker data is preserved.');
          }
        };
        request.onerror = () => fail('Browser sync storage could not be read. Cloud sync is paused; local tracker data is preserved.');
        tx.oncomplete = () => {
          if (settled) return;
          if (!requestSucceeded) {
            fail('Browser sync storage read failed. Cloud sync is paused; local tracker data is preserved.');
            return;
          }
          settled = true;
          resolve(result);
        };
        tx.onabort = tx.onerror = () => fail('Browser sync storage read failed. Cloud sync is paused; local tracker data is preserved.');
      });
    },
    async updateAccount(userId, update) {
      const db = await database();
      return new Promise((resolve, reject) => {
        let tx, nextState;
        try { tx = db.transaction(ACCOUNT_STORE, 'readwrite'); }
        catch { reject(new Error('Browser sync storage could not be written. Cloud sync is paused; local tracker data is preserved.')); return; }
        const store = tx.objectStore(ACCOUNT_STORE), request = store.get(userId);
        request.onsuccess = () => {
          try {
            nextState = update(request.result ? clone(request.result) : defaultAccount(userId));
            if (!nextState || nextState.userId !== userId || nextState.version !== STATE_VERSION) throw new Error('Invalid sync state.');
            store.put(clone(nextState));
          } catch {
            try { tx.abort(); } catch { /* The transaction may already have ended. */ }
            reject(new Error('Browser sync state could not be updated. Cloud sync is paused; local tracker data is preserved.'));
          }
        };
        request.onerror = () => {
          try { tx.abort(); } catch { /* The transaction may already have ended. */ }
          reject(new Error('Browser sync storage could not be read. Cloud sync is paused; local tracker data is preserved.'));
        };
        tx.oncomplete = () => resolve(clone(nextState));
        tx.onabort = tx.onerror = () => reject(new Error('Browser sync storage write failed. Cloud sync is paused; local tracker data is preserved.'));
      });
    },
  };
}

function requireUserId(userId) {
  if (typeof userId !== 'string' || !userId.trim()) throw new Error('A signed-in account is required for cloud sync storage.');
  return userId;
}

/** Account-scoped durable state. It never uses localStorage as a sync fallback. */
export function createSyncStateStore({ indexedDBRef = globalThis.indexedDB, backend = indexedDbBackend(indexedDBRef) } = {}) {
  return {
    async open() {
      if (typeof backend?.getAccount !== 'function' || typeof backend?.updateAccount !== 'function') {
        throw new Error('Browser sync storage is unavailable. Cloud sync is paused; local tracker data is preserved.');
      }
      await backend.getAccount('__ritual_habit_storage_probe__');
      return true;
    },
    async getAccount(userId) {
      userId = requireUserId(userId);
      const state = await backend.getAccount(userId);
      if (!state) return defaultAccount(userId);
      if (state.userId !== userId || state.version !== STATE_VERSION || !Array.isArray(state.conflicts)) {
        throw new Error('Saved sync state is invalid. Cloud sync is paused; local tracker data is preserved.');
      }
      return state;
    },
    async initializeBaseFromRead(userId, snapshot, revision) {
      userId = requireUserId(userId);
      if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('The cloud revision could not be verified. Sync state was not changed.');
      return backend.updateAccount(userId, (state) => state.base ? state : {
        ...state,
        base: { snapshot: clone(snapshot), revision, source: 'initial-cloud-read' },
      });
    },
    async setPending(userId, { snapshot, generation, baseRevision = null, requiresReconciliation = false }) {
      userId = requireUserId(userId);
      if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('The local sync generation is invalid.');
      return backend.updateAccount(userId, (state) => {
        if (state.pending && state.pending.generation > generation) return state;
        return { ...state, pending: { snapshot: clone(snapshot), generation, baseRevision, requiresReconciliation: requiresReconciliation === true } };
      });
    },
    async migrateLegacyPending(userId, { snapshot, generation = 0, baseRevision = null }) {
      userId = requireUserId(userId);
      return backend.updateAccount(userId, (state) => state.pending ? state : {
        ...state,
        pending: { snapshot: clone(snapshot), generation, baseRevision, requiresReconciliation: true, migratedFrom: 'localStorage-pending' },
      });
    },
    async acknowledgeSave(userId, { snapshot, revision, savedGeneration, currentGeneration = savedGeneration, currentSnapshot = snapshot }) {
      userId = requireUserId(userId);
      if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(savedGeneration) || savedGeneration < 0
        || !Number.isSafeInteger(currentGeneration) || currentGeneration < savedGeneration) {
        throw new Error('The cloud save acknowledgement is incomplete. Pending data was preserved.');
      }
      return backend.updateAccount(userId, (state) => {
        const pending = state.pending;
        const newerPending = pending && pending.generation > savedGeneration;
        const newerBase = state.base && state.base.revision > revision;
        return {
          ...state,
          // Cross-tab responses can arrive out of order; never move the shared base backwards.
          base: newerBase ? state.base : { snapshot: clone(snapshot), revision, source: 'confirmed-save' },
          pending: newerPending ? pending : currentGeneration > savedGeneration
            ? { snapshot: clone(currentSnapshot), generation: currentGeneration, baseRevision: newerBase ? state.base.revision : revision, requiresReconciliation: false }
            : null,
        };
      });
    },
    async setConflicts(userId, conflicts) {
      userId = requireUserId(userId);
      if (!Array.isArray(conflicts)) throw new Error('Conflict records must be an array.');
      return backend.updateAccount(userId, (state) => ({ ...state, conflicts: clone(conflicts) }));
    },
    async clearConflicts(userId, resolvedIds = []) {
      userId = requireUserId(userId);
      const resolved = new Set(resolvedIds);
      return backend.updateAccount(userId, (state) => ({ ...state, conflicts: state.conflicts.filter((item) => !resolved.has(item?.id)) }));
    },
  };
}
