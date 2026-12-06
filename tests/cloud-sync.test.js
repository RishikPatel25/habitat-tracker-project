import test from 'node:test';
import assert from 'node:assert/strict';
import { accountCacheKey, cacheTrackerSnapshot, mergeTrackerSnapshots, preserveTrackerSnapshot, readAccountCache, readTrackerSnapshot, trackerSnapshotHasData, writeTrackerSnapshot } from '../src/features/cloud/trackerSync.js';
import { calculateDashboardAnalytics } from '../src/features/analytics/calculations.js';
import { saveTrackerWithConflictRecovery } from '../src/features/cloud/trackerWrite.js';

class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

test('snapshot migration preserves historical date strings and all original tracker preferences', () => {
  const storage = new MemoryStorage();
  const snapshot = { habits: [{ id: 'walk', title: 'Walk', startDate: '2024-02-29', schedule: [4] }], archivedHabits: [{ id: 'old', title: 'Old' }], checksData: { '2024-1': { walk: { 29: true } } }, moodData: { '2024-1': { 29: 4 } }, sleepData: { '2024-1': { 29: 8 } }, notes: [{ id: 'n', text: 'Note' }], theme: 'light', themeSettings: { preset: 'sage' }, focusMode: true };
  writeTrackerSnapshot(snapshot, storage);
  assert.deepEqual(readTrackerSnapshot(storage), { ...snapshot, goals: [], schemaVersion: 2 });
  assert.ok(trackerSnapshotHasData(snapshot));
});

test('goals round-trip through local storage and merge by stable ID in cloud snapshots', () => {
  const storage = new MemoryStorage(), local = { goals: [{ id: 'g1', title: 'Local edit' }, { id: 'g2', title: 'Guest goal' }] };
  const cloud = { goals: [{ id: 'g1', title: 'Cloud version' }] };
  const merged = mergeTrackerSnapshots(local, cloud);
  assert.deepEqual(merged.goals, [{ id: 'g1', title: 'Cloud version' }, { id: 'g2', title: 'Guest goal' }]);
  writeTrackerSnapshot(merged, storage);
  assert.deepEqual(readTrackerSnapshot(storage).goals, merged.goals);
  assert.equal(trackerSnapshotHasData({ goals: [merged.goals[0]] }), true);
});

test('migration merges by stable IDs, keeps completion truth, prefers cloud conflicts, and deduplicates records', () => {
  const local = { habits: [{ id: 'a', title: 'Local rename' }, { id: 'b', title: 'Local only' }], checksData: { '2026-9': { a: { 1: true, 2: false }, b: { 3: true } } }, moodData: { '2026-9': { 1: 2, 2: 4 } }, notes: [{ id: 'same', text: 'old' }, { id: 'local', text: 'keep' }], theme: 'light' };
  const cloud = { habits: [{ id: 'a', title: 'Cloud version' }], checksData: { '2026-9': { a: { 1: false, 2: true } } }, moodData: { '2026-9': { 1: 5 } }, notes: [{ id: 'same', text: 'cloud' }], theme: 'dark' };
  const merged = mergeTrackerSnapshots(local, cloud);
  assert.deepEqual(merged.habits, [{ id: 'a', title: 'Cloud version' }, { id: 'b', title: 'Local only' }]);
  assert.deepEqual(merged.checksData['2026-9'].a, { 1: true, 2: true });
  assert.equal(merged.checksData['2026-9'].b[3], true);
  assert.deepEqual(merged.moodData['2026-9'], { 1: 5, 2: 4 });
  assert.deepEqual(merged.notes.map((note) => note.id), ['same', 'local']);
  assert.equal(merged.theme, 'light', 'local preference fills an absent cloud theme settings record');
  assert.equal(local.checksData['2026-9'].a[2], false, 'merge does not mutate the local snapshot');
});

test('account cache is namespaced, independent, and guest recovery backups never overwrite', () => {
  const storage = new MemoryStorage(), first = { habits: [{ id: 'a', title: 'A' }] }, second = { habits: [{ id: 'b', title: 'B' }] };
  assert.notEqual(accountCacheKey('user one'), accountCacheKey('user_two'));
  cacheTrackerSnapshot('user one', first, storage);cacheTrackerSnapshot('user_two', second, storage);
  assert.equal(readAccountCache('user one', storage).habits[0].id, 'a');
  assert.equal(readAccountCache('user_two', storage).habits[0].id, 'b');
  storage.setItem('ht_habits', JSON.stringify(first.habits));
  const backup1 = preserveTrackerSnapshot(storage, 100), backup2 = preserveTrackerSnapshot(storage, 100);
  assert.notEqual(backup1, backup2);
  assert.deepEqual(JSON.parse(storage.getItem(backup1)).ht_habits, JSON.stringify(first.habits));
});

test('default theme initialization alone does not trigger a misleading local-data import prompt', () => {
  assert.equal(trackerSnapshotHasData({ themeSettings: { preset: 'midnight', appearance: 'dark', accent: '#d9dee8', background: '#080a0f', surface: '#11151c', density: 'comfortable' } }), false);
  assert.equal(trackerSnapshotHasData({ themeSettings: { preset: 'sage', appearance: 'light' } }), true);
});

test('migration round-trip preserves the analytics snapshot from source habit records', () => {
  const local = { habits: [{ id: 'walk', title: 'Walk', schedule: [1, 2, 3, 4, 5], startDate: '2026-10-01' }], checksData: { '2026-9': { walk: { 1: true, 2: false, 5: true, 9: true } } }, moodData: { '2026-9': { 1: 4 } }, sleepData: { '2026-9': { 1: 7 } } };
  const cloud = { habits: [{ id: 'read', title: 'Read', schedule: [0, 6], startDate: '2026-10-01' }], checksData: { '2026-9': { read: { 3: true } } } };
  const merged = mergeTrackerSnapshots(local, cloud),storage=new MemoryStorage();writeTrackerSnapshot(merged,storage);
  const after=readTrackerSnapshot(storage),run=(snapshot)=>calculateDashboardAnalytics({habits:snapshot.habits,checksData:snapshot.checksData,sleepData:snapshot.sleepData,year:2026,month:9,now:new Date(2026,9,17,12)});
  assert.deepEqual(run(after),run(merged));
});

test('concurrent saves recover a stale revision by loading, merging, and retrying', async () => {
  let revision = 1;
  let document = { habits: [{ id: 'existing', title: 'Existing' }] };
  const client = {
    async saveTracker(_userId, data, expectedRevision) {
      if (expectedRevision !== revision) throw Object.assign(new Error('Tracker revision conflict.'), { code: '40001' });
      document = structuredClone(data);
      revision++;
      return [{ revision }];
    },
    async getTracker() { return { data: structuredClone(document), revision }; },
  };
  const [first, second] = await Promise.all([
    saveTrackerWithConflictRecovery(client, 'user-1', { habits: [{ id: 'first', title: 'First' }] }, 1),
    saveTrackerWithConflictRecovery(client, 'user-1', { habits: [{ id: 'second', title: 'Second' }] }, 1),
  ]);
  assert.equal(first.revision, 2);
  assert.equal(second.revision, 3);
  assert.deepEqual(document.habits.map((habit) => habit.id).sort(), ['first', 'second']);
});

test('conflict recovery returns merged data for local application and does not retry unrelated failures', async () => {
  const calls = [];
  const client = {
    async saveTracker(_userId, data, revision) {
      calls.push({ data, revision });
      if (calls.length === 1) throw Object.assign(new Error('revision conflict'), { status: 409 });
      return [{ revision: 6 }];
    },
    async getTracker() { return { revision: 5, data: { notes: [{ id: 'cloud-note', text: 'Cloud' }] } }; },
  };
  const result = await saveTrackerWithConflictRecovery(client, 'user-1', { notes: [{ id: 'local-note', text: 'Local' }] }, 4);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].revision, 4);
  assert.equal(calls[1].revision, 5);
  assert.deepEqual(result.snapshot.notes.map((note) => note.id).sort(), ['cloud-note', 'local-note']);
  assert.equal(result.merged, true);
  await assert.rejects(saveTrackerWithConflictRecovery({ saveTracker: async () => { throw new Error('network offline'); } }, 'user-1', {}, 1), /network offline/);
});

test('save without a returned revision requires the caller to verify the saved row', async () => {
  const result = await saveTrackerWithConflictRecovery({ saveTracker: async () => [{ success: true }] }, 'user-1', { notes: [] }, 7);
  assert.equal(result.revision, null);
});

// Stage 1 conflict fixtures include the last acknowledged common snapshot as
// the third argument. The current two-way merge ignores it; these assertions
// record the intended three-way semantics for Stage 2 without changing runtime.
test('a local habit deletion is retained when the cloud copy is unchanged from the base', () => {
  const base = { habits: [{ id: 'h1', title: 'Read', schedule: [1, 2, 3] }] };
  const local = { habits: [] };
  const cloud = structuredClone(base);
  assert.deepEqual(mergeTrackerSnapshots(local, cloud, base).habits, []);
});

test('a local completion uncheck is retained when the cloud completion is unchanged from the base', () => {
  const base = { checksData: { '2026-11': { h1: { 4: true } } } };
  const local = { checksData: { '2026-11': { h1: { 4: false } } } };
  const cloud = structuredClone(base);
  assert.equal(mergeTrackerSnapshots(local, cloud, base).checksData['2026-11'].h1[4], false);
});

test('a local habit rename is retained when cloud has not edited that habit', () => {
  const base = { habits: [{ id: 'h1', title: 'Read', schedule: [1, 2, 3] }] };
  const local = { habits: [{ ...base.habits[0], title: 'Read every day' }] };
  const cloud = structuredClone(base);
  assert.equal(mergeTrackerSnapshots(local, cloud, base).habits[0].title, 'Read every day');
});

test('archiving a habit on one device replaces its unchanged active cloud lifecycle state', () => {
  const habit = { id: 'h1', title: 'Read', schedule: [1, 2, 3] };
  const base = { habits: [habit], archivedHabits: [] };
  const local = { habits: [], archivedHabits: [{ ...habit, archivedAt: '2026-11-10' }] };
  const merged = mergeTrackerSnapshots(local, structuredClone(base), base);
  assert.deepEqual(merged.habits, []);
  assert.deepEqual(merged.archivedHabits, local.archivedHabits);
});

test('restoring a habit on one device replaces its unchanged archived cloud lifecycle state', () => {
  const archived = { id: 'h1', title: 'Read', schedule: [1, 2, 3], archivedAt: '2026-11-10' };
  const restored = { id: 'h1', title: 'Read', schedule: [1, 2, 3] };
  const base = { habits: [], archivedHabits: [archived] };
  const local = { habits: [restored], archivedHabits: [] };
  const merged = mergeTrackerSnapshots(local, structuredClone(base), base);
  assert.deepEqual(merged.habits, [restored]);
  assert.deepEqual(merged.archivedHabits, []);
});

test('local goal edits and deletions are retained when cloud goals are unchanged from the base', () => {
  const base = { goals: [{ id: 'g1', title: 'Read 5 books', targetCount: 5 }, { id: 'g2', title: 'Walk daily', targetCount: 30 }] };
  const local = { goals: [{ ...base.goals[0], title: 'Read 8 books', targetCount: 8 }] };
  const merged = mergeTrackerSnapshots(local, structuredClone(base), base);
  assert.deepEqual(merged.goals, local.goals);
});

test('local note edits and deletions are retained when cloud notes are unchanged from the base', () => {
  const base = { notes: [{ id: 'n1', text: 'Old note' }, { id: 'n2', text: 'Remove this' }] };
  const local = { notes: [{ id: 'n1', text: 'Edited note' }] };
  const merged = mergeTrackerSnapshots(local, structuredClone(base), base);
  assert.deepEqual(merged.notes, local.notes);
});

test('local mood and sleep edits replace unchanged cloud values for the same date', () => {
  const base = { moodData: { '2026-11': { 5: 3 } }, sleepData: { '2026-11': { 5: 7 } } };
  const local = { moodData: { '2026-11': { 5: 5 } }, sleepData: { '2026-11': { 5: 8.5 } } };
  const merged = mergeTrackerSnapshots(local, structuredClone(base), base);
  assert.equal(merged.moodData['2026-11'][5], 5);
  assert.equal(merged.sleepData['2026-11'][5], 8.5);
});

test('local theme settings and focus-mode disable are retained when cloud is unchanged', () => {
  const base = { theme: 'dark', themeSettings: { preset: 'obsidian', appearance: 'dark' }, focusMode: true };
  const local = { theme: 'light', themeSettings: { preset: 'sage', appearance: 'light' }, focusMode: false };
  const merged = mergeTrackerSnapshots(local, structuredClone(base), base);
  assert.equal(merged.theme, 'light');
  assert.deepEqual(merged.themeSettings, local.themeSettings);
  assert.equal(merged.focusMode, false);
});

test('local habit ordering is retained when cloud ordering is unchanged from the base', () => {
  const base = { habits: [{ id: 'h1', title: 'Read' }, { id: 'h2', title: 'Walk' }] };
  const local = { habits: [...base.habits].reverse() };
  const merged = mergeTrackerSnapshots(local, structuredClone(base), base);
  assert.deepEqual(merged.habits.map((habit) => habit.id), ['h2', 'h1']);
});

test('independent additions from both devices are retained together', () => {
  const base = { habits: [] };
  const local = { habits: [{ id: 'local-habit', title: 'Read' }] };
  const cloud = { habits: [{ id: 'cloud-habit', title: 'Walk' }] };
  const merged = mergeTrackerSnapshots(local, cloud, base);
  assert.deepEqual(merged.habits.map((habit) => habit.id).sort(), ['cloud-habit', 'local-habit']);
});

test('independent edits to different fields of one habit are combined', () => {
  const base = { habits: [{ id: 'h1', title: 'Read', emoji: '📖', schedule: [1, 3] }] };
  const local = { habits: [{ ...base.habits[0], title: 'Read deeply' }] };
  const cloud = { habits: [{ ...base.habits[0], emoji: '📚' }] };
  assert.deepEqual(mergeTrackerSnapshots(local, cloud, base).habits, [{ id: 'h1', title: 'Read deeply', emoji: '📚', schedule: [1, 3] }]);
});

test('different edits to the same habit field are surfaced as a conflict without discarding either value', () => {
  const base = { habits: [{ id: 'h1', title: 'Read' }] };
  const local = { habits: [{ id: 'h1', title: 'Read daily' }] };
  const cloud = { habits: [{ id: 'h1', title: 'Read nightly' }] };
  const merged = mergeTrackerSnapshots(local, cloud, base);
  assert.ok(merged.conflicts?.some((conflict) => conflict.type === 'field' && conflict.recordId === 'h1' && conflict.field === 'title'
    && conflict.localValue === 'Read daily' && conflict.cloudValue === 'Read nightly'));
});

test('local deletion versus a concurrent cloud edit is surfaced and preserves the edited record for recovery', () => {
  const base = { habits: [{ id: 'h1', title: 'Read' }] };
  const local = { habits: [] };
  const cloud = { habits: [{ id: 'h1', title: 'Read nightly' }] };
  const merged = mergeTrackerSnapshots(local, cloud, base);
  assert.ok(merged.conflicts?.some((conflict) => conflict.type === 'delete-edit' && conflict.recordId === 'h1'
    && conflict.deletedBy === 'local' && conflict.editedRecord?.title === 'Read nightly'));
});
