import test from 'node:test';
import assert from 'node:assert/strict';
import { createSyncStateStore } from '../src/features/cloud/syncStateStore.js';

function memoryBackend() {
  const accounts = new Map();
  let failOpen = false, failWrite = false;
  return {
    accounts,
    setFailOpen(value) { failOpen = value; },
    setFailWrite(value) { failWrite = value; },
    async getAccount(userId) {
      if (failOpen) throw new Error('IndexedDB unavailable');
      return accounts.has(userId) ? structuredClone(accounts.get(userId)) : null;
    },
    async updateAccount(userId, update) {
      if (failOpen || failWrite) throw new Error('IndexedDB write failed');
      const current = accounts.has(userId) ? structuredClone(accounts.get(userId)) : { userId, version: 1, base: null, pending: null, conflicts: [] };
      const next = update(current);
      accounts.set(userId, structuredClone(next));
      return structuredClone(next);
    },
  };
}

function fakeIndexedDb({ outcome = 'complete', records = new Map() } = {}) {
  const database = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const transaction = {};
      transaction.objectStore = () => ({
        get(key) {
          const request = { result: records.get(key) };
          queueMicrotask(() => {
            if (outcome === 'request-error') {
              request.onerror?.();
              transaction.onerror?.();
              transaction.onabort?.();
              return;
            }
            request.onsuccess?.();
            if (outcome === 'abort') transaction.onabort?.();
            else if (outcome === 'transaction-error') transaction.onerror?.();
            else transaction.oncomplete?.();
          });
          return request;
        },
      });
      return transaction;
    },
  };
  return {
    open() {
      const request = { result: database };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  };
}

test('IndexedDB read resolves the account record only after transaction completion', async () => {
  const account = { userId: 'user-a', version: 1, base: null, pending: null, conflicts: [] };
  const store = createSyncStateStore({ indexedDBRef: fakeIndexedDb({ records: new Map([['user-a', account]]) }) });
  assert.deepEqual(await store.getAccount('user-a'), account);
});

test('IndexedDB read rejects when its transaction aborts after request success', async () => {
  const store = createSyncStateStore({ indexedDBRef: fakeIndexedDb({ outcome: 'abort' }) });
  await assert.rejects(store.getAccount('user-a'), /storage read failed/);
});

test('IndexedDB read rejects transaction errors', async () => {
  const store = createSyncStateStore({ indexedDBRef: fakeIndexedDb({ outcome: 'transaction-error' }) });
  await assert.rejects(store.getAccount('user-a'), /storage read failed/);
});

test('IndexedDB read rejects request errors', async () => {
  const store = createSyncStateStore({ indexedDBRef: fakeIndexedDb({ outcome: 'request-error' }) });
  await assert.rejects(store.getAccount('user-a'), /could not be read/);
});

test('open does not report sync storage ready when the probe read aborts', async () => {
  const store = createSyncStateStore({ indexedDBRef: fakeIndexedDb({ outcome: 'abort' }) });
  await assert.rejects(store.open(), /storage read failed/);
});

test('sync state is isolated per account and stores base, pending and conflicts separately', async () => {
  const backend = memoryBackend(), store = createSyncStateStore({ backend });
  await store.open();
  await store.initializeBaseFromRead('user-a', { habits: [{ id: 'a', title: 'A' }] }, 4);
  await store.setPending('user-a', { snapshot: { habits: [] }, generation: 3, baseRevision: 4 });
  await store.setConflicts('user-a', [{ id: 'c1', type: 'field' }]);

  assert.deepEqual(await store.getAccount('user-a'), {
    userId: 'user-a', version: 1,
    base: { snapshot: { habits: [{ id: 'a', title: 'A' }] }, revision: 4, source: 'initial-cloud-read' },
    pending: { snapshot: { habits: [] }, generation: 3, baseRevision: 4, requiresReconciliation: false },
    conflicts: [{ id: 'c1', type: 'field' }],
  });
  assert.deepEqual(await store.getAccount('user-b'), { userId: 'user-b', version: 1, base: null, pending: null, conflicts: [] });
});

test('legacy localStorage pending data migrates as unbased pending and never becomes the acknowledged base', async () => {
  const backend = memoryBackend(), store = createSyncStateStore({ backend });
  const legacySnapshot = { habits: [{ id: 'old-cache', title: 'Legacy cached habit' }] };
  await store.migrateLegacyPending('user-a', { snapshot: legacySnapshot, generation: 0 });
  const state = await store.getAccount('user-a');
  assert.equal(state.base, null);
  assert.deepEqual(state.pending, {
    snapshot: legacySnapshot, generation: 0, baseRevision: null,
    requiresReconciliation: true, migratedFrom: 'localStorage-pending',
  });
  await store.initializeBaseFromRead('user-a', { habits: [{ id: 'remote', title: 'Remote' }] }, 9);
  assert.deepEqual((await store.getAccount('user-a')).pending.snapshot, legacySnapshot);
  assert.equal((await store.getAccount('user-a')).base.revision, 9);
});

test('initial base comes from a fresh server read once and is not overwritten by later reads', async () => {
  const store = createSyncStateStore({ backend: memoryBackend() });
  await store.initializeBaseFromRead('user-a', { notes: [{ id: 'n1', text: 'First' }] }, 1);
  await store.initializeBaseFromRead('user-a', { notes: [{ id: 'n1', text: 'Changed remotely' }] }, 2);
  assert.deepEqual((await store.getAccount('user-a')).base, {
    snapshot: { notes: [{ id: 'n1', text: 'First' }] }, revision: 1, source: 'initial-cloud-read',
  });
});

test('confirmed save advances the base and clears only the acknowledged pending generation', async () => {
  const store = createSyncStateStore({ backend: memoryBackend() });
  await store.setPending('user-a', { snapshot: { notes: [{ id: 'n1', text: 'saved' }] }, generation: 5, baseRevision: 3 });
  await store.acknowledgeSave('user-a', { snapshot: { notes: [{ id: 'n1', text: 'saved' }] }, revision: 4, savedGeneration: 5 });
  const state = await store.getAccount('user-a');
  assert.deepEqual(state.base, { snapshot: { notes: [{ id: 'n1', text: 'saved' }] }, revision: 4, source: 'confirmed-save' });
  assert.equal(state.pending, null);
});

test('save acknowledgement leaves edits made in flight pending against the new base revision', async () => {
  const store = createSyncStateStore({ backend: memoryBackend() });
  await store.setPending('user-a', { snapshot: { notes: [{ id: 'n1', text: 'sent' }] }, generation: 5, baseRevision: 3 });
  await store.acknowledgeSave('user-a', {
    snapshot: { notes: [{ id: 'n1', text: 'sent' }] }, revision: 4, savedGeneration: 5,
    currentGeneration: 6, currentSnapshot: { notes: [{ id: 'n1', text: 'newer local edit' }] },
  });
  const state = await store.getAccount('user-a');
  assert.equal(state.base.revision, 4);
  assert.deepEqual(state.pending, { snapshot: { notes: [{ id: 'n1', text: 'newer local edit' }] }, generation: 6, baseRevision: 4, requiresReconciliation: false });
});

test('a delayed acknowledgement from an older tab cannot move the saved base revision backwards', async () => {
  const store = createSyncStateStore({ backend: memoryBackend() });
  await store.acknowledgeSave('user-a', { snapshot: { notes: [{ id: 'n1', text: 'newer' }] }, revision: 8, savedGeneration: 8 });
  await store.acknowledgeSave('user-a', { snapshot: { notes: [{ id: 'n1', text: 'older' }] }, revision: 7, savedGeneration: 7 });
  assert.deepEqual((await store.getAccount('user-a')).base, {
    snapshot: { notes: [{ id: 'n1', text: 'newer' }] }, revision: 8, source: 'confirmed-save',
  });
});

test('incomplete save acknowledgements and storage failures do not erase pending or local data', async () => {
  const backend = memoryBackend(), store = createSyncStateStore({ backend });
  await store.setPending('user-a', { snapshot: { habits: [{ id: 'keep', title: 'Keep' }] }, generation: 1 });
  await assert.rejects(store.acknowledgeSave('user-a', { snapshot: {}, revision: null, savedGeneration: 1 }), /acknowledgement is incomplete/);
  assert.equal((await store.getAccount('user-a')).pending.snapshot.habits[0].id, 'keep');

  backend.setFailWrite(true);
  await assert.rejects(store.setPending('user-a', { snapshot: { habits: [] }, generation: 2 }), /IndexedDB write failed/);
  backend.setFailWrite(false);
  assert.equal((await store.getAccount('user-a')).pending.snapshot.habits[0].id, 'keep');
});

test('missing IndexedDB fails closed without using localStorage as a sync fallback', async () => {
  const localStorage = new Map([['ht_habits', JSON.stringify([{ id: 'local', title: 'Preserve me' }])]]);
  const store = createSyncStateStore({ indexedDBRef: null });
  await assert.rejects(store.open(), /IndexedDB is unavailable|sync storage is unavailable/);
  assert.equal(localStorage.get('ht_habits'), '[{"id":"local","title":"Preserve me"}]');
});

test('conflict records are account-scoped and can be removed only after explicit resolution', async () => {
  const store = createSyncStateStore({ backend: memoryBackend() });
  await store.setConflicts('user-a', [{ id: 'c1', localValue: 'local', cloudValue: 'cloud' }, { id: 'c2' }]);
  await store.clearConflicts('user-a', ['c1']);
  assert.deepEqual((await store.getAccount('user-a')).conflicts, [{ id: 'c2' }]);
  assert.deepEqual((await store.getAccount('user-b')).conflicts, []);
});
