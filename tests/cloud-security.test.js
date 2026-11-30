import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('cloud table migration enables forced RLS and scopes every operation to auth.uid()', async () => {
  const sql = await readFile(new URL('../db/migrations/0001_user_tracker_documents.sql', import.meta.url), 'utf8');
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /force row level security/i);
  assert.match(sql, /revoke all on table public\.user_tracker_documents from anon/i);
  assert.match(sql, /references auth\.users\s*\(id\) on delete cascade/i);
  assert.match(sql, /security invoker/i);
  assert.match(sql, /save_my_tracker_document\(p_data jsonb, p_expected_revision bigint\)/i);
  assert.match(sql, /v_user_id := auth\.uid\(\)/i);
  assert.match(sql, /revision conflict/i);
  for (const operation of ['select', 'insert', 'update', 'delete']) assert.match(sql, new RegExp(`for ${operation} to authenticated`, 'i'));
  assert.equal((sql.match(/auth\.uid\(\)/g) || []).length, 6, 'policies and compare-and-save RPC all derive access from the authenticated user');
});

test('forward migration removes direct writes and keeps a narrowly scoped revision-checked RPC', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  assert.match(sql, /revoke all on table public\.user_tracker_documents from public, anon, authenticated/i);
  assert.match(sql, /grant select on table public\.user_tracker_documents to authenticated/i);
  assert.match(sql, /alter role ritual_habit_tracker_writer[\s\S]*?nobypassrls/i);
  assert.match(sql, /grant select, insert, update on table public\.user_tracker_documents to ritual_habit_tracker_writer/i);
  assert.doesNotMatch(sql, /grant [^;]*delete[^;]*on table public\.user_tracker_documents to ritual_habit_tracker_writer/i);
  assert.doesNotMatch(sql, /grant ritual_habit_tracker_writer to (?:public|anon|authenticated)/i);
  assert.doesNotMatch(sql, /grant\s+(?:insert|update|delete|all)[^;]*on table public\.user_tracker_documents to (?:public|anon|authenticated)/i);
  for (const policy of ['Users can create their own tracker', 'Users can update their own tracker', 'Users can delete their own tracker']) {
    assert.match(sql, new RegExp(`drop policy if exists "${policy}"`, 'i'));
  }
  assert.match(sql, /create policy "Users can read their own tracker"[\s\S]*?for select to authenticated[\s\S]*?auth\.uid\(\)\) = user_id/i);
  for (const [policy, operation] of [['Tracker RPC writer can read own tracker', 'select'], ['Tracker RPC writer can create own tracker', 'insert'], ['Tracker RPC writer can update own tracker', 'update']]) {
    assert.match(sql, new RegExp(`create policy "${policy}"[\\s\\S]*?for ${operation} to ritual_habit_tracker_writer[\\s\\S]*?auth\\.uid\\(\\)\\) = user_id`, 'i'));
  }

  const functionSql = sql.split('create or replace function public.save_my_tracker_document')[1].split('alter function public.save_my_tracker_document')[0];
  assert.match(functionSql, /security definer/i);
  assert.match(functionSql, /set search_path = ''/i);
  assert.match(functionSql, /v_user_id := auth\.uid\(\)/i);
  assert.doesNotMatch(functionSql, /p_user_id/i);
  assert.match(functionSql, /v_user_id is null[\s\S]*?42501/i);
  assert.match(functionSql, /jsonb_typeof\(p_data\) is distinct from 'object'/i);
  assert.match(functionSql, /for update/i);
  assert.match(functionSql, /p_expected_revision is distinct from v_revision/i);
  assert.match(functionSql, /revision conflict[\s\S]*?40001/i);
  for (const [field, type] of [['habits', 'array'], ['archivedHabits', 'array'], ['goals', 'array'], ['notes', 'array'], ['checksData', 'object'], ['moodData', 'object'], ['sleepData', 'object']]) {
    assert.match(functionSql, new RegExp(`\\('${field}', '${type}'\\)`));
  }
  assert.match(functionSql, /jsonb_array_elements[\s\S]*?\^\[A-Za-z0-9_-\]\{1,128\}\$[\s\S]*?non-empty title/i);
  assert.match(functionSql, /'themeSettings'[\s\S]*?'object', 'null'/i);
  assert.match(functionSql, /extract_path_text\(p_data, 'theme'\)[\s\S]*?is distinct from 'dark'[\s\S]*?is distinct from 'light'/i);
  assert.match(functionSql, /'focusMode'[\s\S]*?'boolean'/i);
  assert.match(functionSql, /'schemaVersion'[\s\S]*?'number'/i);
  assert.match(sql, /revoke all on function public\.save_my_tracker_document\(jsonb, bigint\) from public, anon, authenticated/i);
  assert.match(sql, /grant execute on function public\.save_my_tracker_document\(jsonb, bigint\) to authenticated/i);
  assert.match(sql, /grant create on schema public to ritual_habit_tracker_writer[\s\S]*?alter function public\.save_my_tracker_document[\s\S]*?revoke create on schema public from ritual_habit_tracker_writer/i);
  assert.match(sql, /alter function public\.save_my_tracker_document\(jsonb, bigint\) owner to ritual_habit_tracker_writer/i);
});

test('safe environment example includes only public Supabase settings, never a service-role key', async () => {
  const example = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(example, /SUPABASE_URL=/);
  assert.match(example, /SUPABASE_ANON_KEY=/);
  assert.doesNotMatch(example, /SERVICE_ROLE|DATABASE_PASSWORD|SECRET_KEY/i);
});

test('development server only exposes its two public config keys and blocks direct environment-file requests', async () => {
  const server = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(server, /process\.env\.SUPABASE_URL/);
  assert.match(server, /process\.env\.SUPABASE_ANON_KEY/);
  assert.doesNotMatch(server, /process\.env\.SUPABASE_SERVICE_ROLE_KEY/);
  assert.match(server, /part === '\.env' \|\| part\.startsWith\('\.env\.'\)/);
});

test('tracker startup never deletes data in response to clear or reset URL parameters', async () => {
  const main = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.doesNotMatch(main, /searchParams\.has\(['"](?:clear|reset)['"]\)/);
});

test('habit actions and note deletion do not interpolate imported IDs into inline JavaScript', async () => {
  const main = await readFile(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.doesNotMatch(main, /onclick="[^\n]*\$\{h\.id\}/);
  assert.doesNotMatch(main, /onclick="deleteNote\('\$\{x\.id\}'\)"/);
  assert.match(main, /data-habit-action=/);
  assert.match(main, /data-note-delete=/);
});
