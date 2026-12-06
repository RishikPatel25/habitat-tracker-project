import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseClient, loadCloudConfig } from '../src/features/cloud/supabaseClient.js';

class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

function response(data, status = 200) { return { ok: status >= 200 && status < 300, status, text: async () => data === null ? '' : JSON.stringify(data) }; }

test('runtime config accepts only a Supabase URL plus publishable key and treats missing config as local-only', async () => {
  const configResponse = (value) => ({ ok: true, json: async () => value });
  assert.deepEqual(await loadCloudConfig(async () => configResponse({ configured: false })), { configured: false });
  await assert.rejects(loadCloudConfig(async () => configResponse({ configured: false, reason: 'private-key-rejected' })), /service-role key was blocked/);
  assert.deepEqual(await loadCloudConfig(async () => configResponse({ configured: true, supabaseUrl: 'https://example.supabase.co/', anonKey: 'a'.repeat(30) })), { configured: true, supabaseUrl: 'https://example.supabase.co', anonKey: 'a'.repeat(30) });
  await assert.rejects(loadCloudConfig(async () => configResponse({ configured: true, supabaseUrl: 'http://example.com', anonKey: 'a'.repeat(30) })), /HTTPS/);
});

test('registration and login validate inputs and persist provider sessions, never credentials', async () => {
  const storage = new MemoryStorage(), calls = [];
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, now: () => 1_800_000_000_000, fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return response({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, user: { id: 'user-1', email: 'a@example.test' } });
  } });
  await assert.rejects(client.signUp('invalid', 'password123', 'http://localhost'), /valid email/);
  await assert.rejects(client.signUp('a@example.test', 'short', 'http://localhost'), /8 characters/);
  const created = await client.signUp('a@example.test', 'password123', 'http://localhost');
  assert.equal(created.user.id, 'user-1');
  assert.equal(JSON.parse(storage.getItem('ht_cloud_session')).refresh_token, 'refresh');
  await client.signIn('a@example.test', 'password123');
  assert.match(calls[1].url, /\/auth\/v1\/token\?grant_type=password/);
  assert.ok(!storage.getItem('ht_cloud_session').includes('password123'));
});

test('email verification registration does not invent a session when the provider requires confirmation', async () => {
  const storage = new MemoryStorage();
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, fetchImpl: async () => response({ user: { id: 'pending', email: 'a@example.test' }, session: null }) });
  const created = await client.signUp('a@example.test', 'password123', 'http://localhost:4173/');
  assert.equal(created.session, null);
  assert.equal(storage.getItem('ht_cloud_session'), null);
});

test('user-scoped REST reads and writes use the authenticated token and reject another client ID', async () => {
  const storage = new MemoryStorage(), calls = [];
  storage.setItem('ht_cloud_session', JSON.stringify({ access_token: 'my-user-access', refresh_token: 'r', expires_at: 2_000_000_000, user: { id: 'mine' } }));
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, now: () => 1_800_000_000_000, fetchImpl: async (url, options) => { calls.push({ url, options });return response([{ user_id: 'mine', data: { habits: [] } }]); } });
  await client.getTracker('mine');
  await client.saveTracker('mine', { habits: [] }, 7);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer my-user-access');
  assert.match(calls[0].url, /user_id=eq\.mine/);
  assert.match(calls[1].url, /rpc\/save_my_tracker_document/);
  assert.deepEqual(JSON.parse(calls[1].options.body), { p_data: { habits: [] }, p_expected_revision: 7 });
  await assert.rejects(client.getTracker('other'), /does not match/);
  await assert.rejects(client.saveTracker('other', {}), /only be saved to the signed-in account/);
});

test('save RPC accepts the full current snapshot shape and rejects malformed known containers before sending', async () => {
  const storage = new MemoryStorage(), calls = [];
  storage.setItem('ht_cloud_session', JSON.stringify({ access_token: 'my-user-access', refresh_token: 'r', expires_at: 2_000_000_000, user: { id: 'mine' } }));
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, fetchImpl: async (url, options) => { calls.push({ url, options });return response([{ user_id: 'mine', revision: 8 }]); } });
  const snapshot = {
    habits: [{ id: 'h1', title: 'Read', schedule: [1, 3] }], archivedHabits: [{ id: 'h2', title: 'Walk' }],
    goals: [{ id: 'g1', title: 'Finish book' }], notes: [{ id: 'n1', text: 'Remember' }],
    checksData: { '2026-10': { h1: { 1: true } } }, moodData: { '2026-10': { 1: 4 } }, sleepData: { '2026-10': { 1: 7.5 } },
    theme: 'dark', themeSettings: { preset: 'obsidian', appearance: 'dark', accent: '#557c66' }, focusMode: false, schemaVersion: 2,
    futurePreference: { enabled: true },
  };
  await client.saveTracker('mine', snapshot, 7);
  assert.match(calls[0].url, /\/rest\/v1\/rpc\/save_my_tracker_document$/);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer my-user-access');
  assert.deepEqual(JSON.parse(calls[0].options.body), { p_data: snapshot, p_expected_revision: 7 });
  await assert.rejects(client.saveTracker('mine', { ...snapshot, checksData: [] }, 8), /checksData must be an object/);
  await assert.rejects(client.saveTracker('mine', { ...snapshot, theme: 'neon' }, 8), /theme must be dark or light/);
  await assert.rejects(client.saveTracker('mine', { ...snapshot, habits: [{ id: 'bad id', title: 'Unsafe' }] }, 8), /invalid or unsafe habit record/);
  await assert.rejects(client.saveTracker('mine', null, 8), /Tracker data must be a JSON object/);
  assert.equal(calls.length, 1, 'invalid known field shapes never reach the database RPC');
});

test('stale tracker revision is exposed for explicit conflict recovery instead of silently overwriting', async () => {
  const storage = new MemoryStorage();
  storage.setItem('ht_cloud_session', JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: 2_000_000_000, user: { id: 'mine' } }));
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, fetchImpl: async () => response({ code: '40001', message: 'Tracker revision conflict. Refresh and merge local changes.' }, 400) });
  await assert.rejects(client.saveTracker('mine', {}, 2), (error) => error.code === '40001' && /revision conflict/.test(error.message));
});

test('expired sessions refresh and logout always clears persisted credentials', async () => {
  const storage = new MemoryStorage(), calls = [];
  storage.setItem('ht_cloud_session', JSON.stringify({ access_token: 'expired', refresh_token: 'r', expires_at: 1, user: { id: 'u' } }));
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, now: () => 1_800_000_000_000, fetchImpl: async (url, options) => { calls.push(url);return url.includes('refresh_token') ? response({ access_token: 'new', refresh_token: 'new-r', expires_in: 3600, user: { id: 'u' } }) : response(null); } });
  assert.equal((await client.getSession()).access_token, 'new');
  await client.signOut();
  assert.equal(storage.getItem('ht_cloud_session'), null);
  assert.equal(calls.length, 2);
});

test('temporary refresh network failures preserve the valid local session for retry', async () => {
  const storage = new MemoryStorage(), saved = { access_token: 'old', refresh_token: 'refresh-me', expires_at: 1, user: { id: 'u' } };
  storage.setItem('ht_cloud_session', JSON.stringify(saved));
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, now: () => 1_800_000_000_000, fetchImpl: async () => { throw new TypeError('Network unavailable'); } });
  await assert.rejects(client.getSession(), /Network unavailable/);
  assert.deepEqual(JSON.parse(storage.getItem('ht_cloud_session')), saved);
});

test('provider rejection of a revoked refresh token clears that unusable session', async () => {
  const storage = new MemoryStorage();
  storage.setItem('ht_cloud_session', JSON.stringify({ access_token: 'old', refresh_token: 'revoked', expires_at: 1, user: { id: 'u' } }));
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, now: () => 1_800_000_000_000, fetchImpl: async () => response({ message: 'Invalid refresh token' }, 400) });
  await assert.rejects(client.getSession(), /Invalid refresh token/);
  assert.equal(storage.getItem('ht_cloud_session'), null);
});

test('cloud tracker rejects imported unsafe habit IDs without accepting the row', async () => {
  const storage = new MemoryStorage();
  storage.setItem('ht_cloud_session', JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: 2_000_000_000, user: { id: 'mine' } }));
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, fetchImpl: async () => response([{ user_id: 'mine', data: { habits: [{ id: 'x\"><img src=x onerror=alert(1)>', title: 'Unsafe' }] } }]) });
  await assert.rejects(client.getTracker('mine'), /invalid or unsafe habits/);
});

test('network and provider authentication errors remain actionable messages', async () => {
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage: new MemoryStorage(), fetchImpl: async () => response({ msg: 'Invalid login credentials' }, 400) });
  await assert.rejects(client.signIn('a@example.test', 'password123'), /Invalid login credentials/);
});

test('PostgREST path errors retain the provider code for endpoint diagnosis', async () => {
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage: new MemoryStorage(), fetchImpl: async () => response({ code: 'PGRST125', message: 'Invalid path specified in request URL' }, 404) });
  await assert.rejects(client.signIn('a@example.test', 'password123'), (error) => error.status === 404 && error.code === 'PGRST125' && /PGRST125/.test(error.message));
});

test('password recovery redirects to the callback, opens a recovery session, and updates the password', async () => {
  const storage = new MemoryStorage(), calls = [];
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, fetchImpl: async (url, options) => { calls.push({ url, options });return url.endsWith('/user') ? response({ id: 'u', email: 'a@example.test' }) : response(null); } });
  await client.requestPasswordReset('a@example.test', 'http://127.0.0.1:4173/signin?recovery=1');
  assert.match(calls[0].url, /\/auth\/v1\/recover\?redirect_to=/);
  assert.equal(new URL(calls[0].url, 'https://unit.supabase.co').searchParams.get('redirect_to'), 'http://127.0.0.1:4173/signin?recovery=1');
  assert.deepEqual(JSON.parse(calls[0].options.body), { email: 'a@example.test' });
  const location = { hash: '#access_token=recovery-access&refresh_token=recovery-refresh&expires_in=3600&type=recovery', pathname: '/signin', search: '?recovery=1' };
  let cleaned = '';
  assert.equal(client.consumeRecoveryRedirect(location, { replaceState: (_state, _title, url) => { cleaned = url; } }), 'recovery');
  assert.equal(cleaned, '/signin');
  assert.equal((await client.getSession()).type, 'recovery');
  await client.updatePassword('new-password');
  assert.match(calls[1].url, /\/auth\/v1\/user/);
  assert.equal(JSON.parse(calls[1].options.body).password, 'new-password');
  assert.equal(client.session.type, 'authenticated');
});

test('invalid and expired recovery callbacks produce a generic error without storing or exposing tokens', () => {
  const storage = new MemoryStorage();
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, fetchImpl: async () => response(null) });
  let cleaned = '';
  const expired = { hash: '#error=access_denied&error_code=otp_expired&error_description=Sensitive%20provider%20detail', pathname: '/signin', search: '?recovery=1' };
  assert.equal(client.consumeRecoveryRedirect(expired, { replaceState: (_state, _title, url) => { cleaned = url; } }), 'error');
  assert.equal(cleaned, '/signin?recovery=1');
  assert.equal(client.session, null);
  assert.equal(JSON.stringify(storage.values).includes('Sensitive'), false);
  assert.equal(client.consumeRecoveryRedirect({ hash: '', pathname: '/signin', search: '?recovery=1' }), 'error');
});

test('recovery callback with missing tokens cannot update a password and ordinary callback sessions still work', async () => {
  const storage = new MemoryStorage();
  const client = createSupabaseClient({ supabaseUrl: 'https://unit.supabase.co', anonKey: 'public-anon-key-1234567890', storage, fetchImpl: async () => response(null) });
  assert.equal(client.consumeRecoveryRedirect({ hash: '#access_token=partial&type=recovery', pathname: '/signin', search: '?recovery=1' }), 'error');
  await assert.rejects(client.updatePassword('new-password'), /reset link has expired/);
  const result = client.consumeRecoveryRedirect({ hash: '#access_token=signup-access&refresh_token=signup-refresh&type=signup', pathname: '/signin', search: '' });
  assert.equal(result, 'session');
  assert.equal(client.session.type, 'authenticated');
});
