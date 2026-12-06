import test, { after, before } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { createSupabaseClient } from '../src/features/cloud/supabaseClient.js';
import { parseTestEnvironment, TEST_PROJECT_REF, TEST_PROJECT_URL } from '../scripts/test-environment.js';

const supabaseUrl = process.env.SUPABASE_URL || '';
const anonKey = process.env.SUPABASE_ANON_KEY || '';
// Reuse the strict disposable-project parser here too, so directly invoking
// this test file cannot bypass the test runner's project/key guard.
parseTestEnvironment(`SUPABASE_URL=${supabaseUrl}\nSUPABASE_ANON_KEY=${anonKey}`);
if (supabaseUrl !== TEST_PROJECT_URL) throw new Error('Refusing API tests outside the dedicated disposable Supabase project.');

const accountSpecs = [
  { label: 'User A', email: process.env.RITUAL_API_TEST_USER_A_EMAIL, password: process.env.RITUAL_API_TEST_USER_A_PASSWORD },
  { label: 'User B', email: process.env.RITUAL_API_TEST_USER_B_EMAIL, password: process.env.RITUAL_API_TEST_USER_B_PASSWORD },
];
for (const account of accountSpecs) {
  if (!account.email || !account.password) throw new Error('Both pre-provisioned synthetic API test accounts are required.');
}

class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

const runId = randomUUID().replaceAll('-', '');
const accounts = accountSpecs.map((spec, index) => ({
  label: spec.label,
  client: createSupabaseClient({ supabaseUrl, anonKey, storage: new MemoryStorage() }),
  email: spec.email,
  password: spec.password,
  letter: index === 0 ? 'a' : 'b',
  baseline: null,
  currentRevision: null,
  knownTestData: new Set(),
}));

function fingerprint(value) {
  const canonical = (item) => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === 'object'
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonical(item[key])]))
      : item;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function markerId(account, version) {
  return `rh-api-${runId}-${account.letter}-${version}`;
}

function withMarker(snapshot, account, version) {
  if (Object.hasOwn(snapshot, 'notes') && !Array.isArray(snapshot.notes)) {
    throw new Error(`${account.label} has a malformed notes collection. No tracker data was changed.`);
  }
  const marker = markerId(account, version);
  return {
    ...structuredClone(snapshot),
    notes: [
      ...(snapshot.notes || []),
      { id: marker, text: `RITUAL_HABIT_API_TEST_${runId}_${account.letter.toUpperCase()}_${version}` },
    ],
  };
}

function safeFailure(label, error) {
  const status = Number.isInteger(error?.status) ? ` HTTP ${error.status}` : '';
  const code = typeof error?.code === 'string' && /^[A-Z0-9]{1,10}$/.test(error.code) ? ` (${error.code})` : '';
  return new Error(`${label} failed${status}${code}; response details were withheld.`);
}

async function ownTracker(account) {
  try { return await account.client.getTracker(account.client.session?.user?.id); }
  catch (error) { throw safeFailure(`${account.label} tracker read`, error); }
}

function assertSafeRow(account, row) {
  if (!row || row.user_id !== account.client.session?.user?.id || !row.data || typeof row.data !== 'object' || Array.isArray(row.data)
      || !Number.isSafeInteger(Number(row.revision)) || Number(row.revision) < 1) {
    throw new Error(`${account.label} must already have one valid tracker row. No tracker data was changed.`);
  }
}

async function crossUserRead(reader, targetUserId) {
  const query = new URLSearchParams({ user_id: `eq.${targetUserId}`, select: 'user_id,data,revision' });
  let response;
  try {
    response = await fetch(`${supabaseUrl}/rest/v1/user_tracker_documents?${query}`, {
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${reader.client.session.access_token}`,
      },
    });
  } catch {
    throw new Error(`${reader.label} cross-user tracker request failed before receiving a response.`);
  }
  if (!response.ok) throw new Error(`${reader.label} cross-user tracker request returned HTTP ${response.status}.`);
  let rows;
  try { rows = await response.json(); } catch { throw new Error('Cross-user tracker response was not valid JSON.'); }
  if (!Array.isArray(rows)) throw new Error('Cross-user tracker response was not a row array.');
  return rows;
}

async function rawTableWrite(account, method, query, body) {
  const headers = {
    apikey: anonKey,
    Authorization: `Bearer ${account.client.session.access_token}`,
    Prefer: 'return=minimal',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  try {
    const search = query ? `?${query}` : '';
    return await fetch(`${supabaseUrl}/rest/v1/user_tracker_documents${search}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error(`${account.label} direct ${method} request failed before receiving a response.`);
  }
}

function assertWriteDenied(response, account, method) {
  if (![401, 403].includes(response.status)) {
    throw new Error(`${account.label} direct ${method} was not rejected with an authorization response (HTTP ${response.status}).`);
  }
}

async function saveAndTrack(account, snapshot, expectedRevision, label) {
  account.knownTestData.add(fingerprint(snapshot));
  let result;
  try { result = await account.client.saveTracker(account.client.session.user.id, snapshot, expectedRevision); }
  catch (error) { throw safeFailure(label, error); }

  const row = Array.isArray(result) ? result[0] : null;
  const nextRevision = Number(row?.revision);
  // Record a successful write immediately, before assertions, so after() can
  // restore the baseline even if the returned representation is malformed.
  account.currentRevision = Number.isSafeInteger(nextRevision) ? nextRevision : expectedRevision + 1;
  if (!row || row.user_id !== account.client.session.user.id || account.currentRevision <= expectedRevision) {
    throw new Error(`${label} returned an invalid row or revision.`);
  }
  return row;
}

before(async () => {
  for (const account of accounts) {
    let session;
    try { session = await account.client.signIn(account.email.trim(), account.password); }
    catch (error) { throw safeFailure(`${account.label} disposable-project authentication`, error); }
    if (!session?.user?.id || session.user.email?.trim().toLowerCase() !== account.email.trim().toLowerCase()) {
      throw new Error(`${account.label} authentication did not match its configured synthetic account. No tracker data was changed.`);
    }
  }

  if (accounts[0].client.session.user.id === accounts[1].client.session.user.id) {
    throw new Error('User A and User B resolved to the same account. No tracker data was changed.');
  }

  for (const account of accounts) {
    const row = await ownTracker(account);
    assertSafeRow(account, row);
    account.baseline = { data: structuredClone(row.data), revision: Number(row.revision) };
    account.currentRevision = account.baseline.revision;
  }
});

after(async () => {
  const cleanupFailures = [];
  for (const account of accounts) {
    if (!account.baseline || !account.knownTestData.size) continue;
    try {
      const current = await ownTracker(account);
      if (!current) throw new Error('tracker row is missing');
      const currentFingerprint = fingerprint(current.data);
      if (currentFingerprint === fingerprint(account.baseline.data)) continue;
      if (!account.knownTestData.has(currentFingerprint)) {
        // Never overwrite a concurrent edit made outside this test run.
        throw new Error('tracker changed outside this test run; refusing automatic restore');
      }
      const restored = await account.client.saveTracker(account.client.session.user.id, account.baseline.data, Number(current.revision));
      const restoredRow = Array.isArray(restored) ? restored[0] : null;
      if (!restoredRow || restoredRow.user_id !== account.client.session.user.id
          || fingerprint(restoredRow.data) !== fingerprint(account.baseline.data)) {
        throw new Error('restore response did not match the original tracker document');
      }
    } catch {
      cleanupFailures.push(account.label);
    }
  }
  if (cleanupFailures.length) {
    throw new Error(`Automatic cleanup could not safely restore ${cleanupFailures.join(' and ')}. Follow the manual cleanup instructions in tests/SUPABASE_API_E2E_TESTS.md.`);
  }
});

test('both pre-provisioned users authenticate and can read only their own tracker', async () => {
  const [userA, userB] = accounts;
  const [rowA, rowB] = await Promise.all([ownTracker(userA), ownTracker(userB)]);
  assertSafeRow(userA, rowA);
  assertSafeRow(userB, rowB);

  for (const [reader, other] of [[userA, userB], [userB, userA]]) {
    const rows = await crossUserRead(reader, other.client.session.user.id);
    if (rows.length !== 0) throw new Error(`${reader.label} could read another user's tracker row.`);
  }
});

test('both users can save and update their own documents without changing the other user', async () => {
  const [userA, userB] = accounts;
  for (const [account, other] of [[userA, userB], [userB, userA]]) {
    const otherBefore = await ownTracker(other);
    const version1 = withMarker(account.baseline.data, account, 'v1');
    const saved = await saveAndTrack(account, version1, account.currentRevision, `${account.label} marker API save`);
    if (fingerprint(saved.data) !== fingerprint(version1)) throw new Error(`${account.label} save did not preserve the submitted snapshot.`);
    const otherAfterSave = await ownTracker(other);
    if (fingerprint(otherAfterSave.data) !== fingerprint(otherBefore.data) || Number(otherAfterSave.revision) !== Number(otherBefore.revision)) {
      throw new Error(`${account.label} save changed the other user's tracker.`);
    }

    const version2 = withMarker(version1, account, 'v2');
    const updated = await saveAndTrack(account, version2, account.currentRevision, `${account.label} API update`);
    if (fingerprint(updated.data) !== fingerprint(version2)) throw new Error(`${account.label} update did not preserve the submitted snapshot.`);
    const otherAfterUpdate = await ownTracker(other);
    if (fingerprint(otherAfterUpdate.data) !== fingerprint(otherBefore.data) || Number(otherAfterUpdate.revision) !== Number(otherBefore.revision)) {
      throw new Error(`${account.label} update changed the other user's tracker.`);
    }
  }
});

test('a forged user_id in User A document data cannot change row ownership or User B data', async () => {
  const [userA, userB] = accounts;
  const beforeB = await ownTracker(userB);
  const forged = { ...withMarker(userA.baseline.data, userA, 'forged'), user_id: userB.client.session.user.id };
  const saved = await saveAndTrack(userA, forged, userA.currentRevision, 'User A forged-identity save');
  if (saved.user_id !== userA.client.session.user.id) throw new Error('Forged document identity changed the actual tracker row owner.');

  const readA = await ownTracker(userA);
  if (!readA || readA.user_id !== userA.client.session.user.id) throw new Error('User A could not read the actual User A row after forged input.');
  const afterB = await ownTracker(userB);
  if (fingerprint(afterB.data) !== fingerprint(beforeB.data) || Number(afterB.revision) !== Number(beforeB.revision)) {
    throw new Error('Forged User A input changed User B tracker data.');
  }
});

test('direct PostgREST INSERT, UPDATE, and DELETE are rejected for both users', async () => {
  for (const account of accounts) {
    const missingId = randomUUID();
    const insert = await rawTableWrite(account, 'POST', '', {
      user_id: account.client.session.user.id,
      data: { notes: [{ id: `blocked-${runId}`, text: 'should not be inserted' }] },
      revision: 1,
    });
    assertWriteDenied(insert, account, 'INSERT');

    const update = await rawTableWrite(account, 'PATCH', `user_id=eq.${missingId}`, { data: { notes: [] } });
    assertWriteDenied(update, account, 'UPDATE');

    const remove = await rawTableWrite(account, 'DELETE', `user_id=eq.${missingId}`);
    assertWriteDenied(remove, account, 'DELETE');
  }

  // The update/delete probes use fresh UUIDs and the insert uses an existing
  // primary key, so even an unexpected permissive result cannot alter/create
  // tracker data. Assert the original rows remain readable and intact.
  for (const account of accounts) {
    const row = await ownTracker(account);
    if (!row || (!account.knownTestData.has(fingerprint(row.data)) && fingerprint(row.data) !== fingerprint(account.baseline.data))) {
      throw new Error(`${account.label} tracker changed unexpectedly during direct-write probes.`);
    }
  }
});

test('a stale expected revision returns SQLSTATE 40001 without changing either tracker', async () => {
  const [userA, userB] = accounts;
  const beforeA = await ownTracker(userA), beforeB = await ownTracker(userB);
  const staleRevision = userA.baseline.revision;
  if (staleRevision === userA.currentRevision) throw new Error('Test precondition failed: the current revision is not newer than the saved baseline.');

  const staleSnapshot = withMarker(beforeA.data, userA, 'stale');
  userA.knownTestData.add(fingerprint(staleSnapshot));
  let conflictCode = null;
  try {
    await userA.client.saveTracker(userA.client.session.user.id, staleSnapshot, staleRevision);
  } catch (error) {
    conflictCode = error?.code;
  }
  if (conflictCode !== '40001') throw new Error('Stale save did not return the expected SQLSTATE 40001 conflict.');

  const afterA = await ownTracker(userA), afterB = await ownTracker(userB);
  if (fingerprint(afterA.data) !== fingerprint(beforeA.data) || Number(afterA.revision) !== Number(beforeA.revision)) {
    throw new Error('Rejected stale write changed User A tracker data.');
  }
  if (fingerprint(afterB.data) !== fingerprint(beforeB.data) || Number(afterB.revision) !== Number(beforeB.revision)) {
    throw new Error('User A stale write changed User B tracker data.');
  }
});
