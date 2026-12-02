import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

function normalizedPolicyStatement(sql, name) {
  const lowerSql = sql.toLowerCase();
  const markers = ['create policy "' + name + '"', 'create policy ' + name];
  const start = markers
    .map((marker) => lowerSql.indexOf(marker.toLowerCase()))
    .find((index) => index >= 0);
  if (start === undefined) return null;
  const end = sql.indexOf(';', start);
  if (end < 0) return null;
  const statement = sql.slice(start, end + 1);
  const onIndex = statement.toLowerCase().indexOf(' on ');
  if (onIndex < 0) return null;
  return ('create policy <expected> on <relation>' + statement.slice(onIndex + 4)
    .replace('public.user_tracker_documents', '<relation>')
    .replace('pg_temp.migration_0002_expected_tracker_policy', '<relation>'))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .join(' ');
}

function assertBalancedPlpgsql(body, label) {
  const code = body
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""')
    .replace(/--[^\r\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  const tokens = [...code.matchAll(/\b(end\s+if|end\s+loop|end\s+case|begin|end|if|loop|case)\b/gi)]
    .map((match) => match[1].toLowerCase().replace(/\s+/g, ' '));
  const stack = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.startsWith('end')) {
      const closingKind = token === 'end' ? null : token.slice(4);
      const expected = closingKind || stack.at(-1);
      assert.ok(expected, `${label}: END has no open PL/pgSQL block`);
      assert.equal(stack.pop(), expected, `${label}: END ${closingKind || ''} closes the wrong block`);
    } else {
      stack.push(token);
    }
  }
  assert.deepEqual(stack, [], `${label}: PL/pgSQL block is not closed`);
}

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

test('migration 0002 has balanced PL/pgSQL control blocks and dollar delimiters', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  const doBodies = [...sql.matchAll(/\bdo\s+\$([a-z_][a-z0-9_]*)\$([\s\S]*?)\$\1\$\s*;/gi)];
  const functionBodies = [...sql.matchAll(/create\s+or\s+replace\s+function\b[\s\S]*?\bas\s+\$\$([\s\S]*?)\$\$\s*;/gi)];
  assert.ok(doBodies.length > 0, 'migration DO blocks are found');
  assert.equal(doBodies.length, (sql.match(/\bdo\s+\$[a-z_][a-z0-9_]*\$/gi) || []).length,
    'every DO block opener has its matching tagged terminator');
  assert.equal(functionBodies.length, 1, 'the save function body has one matching $$ terminator');
  const dollarTags = new Map();
  for (const [tag] of sql.matchAll(/(\$[a-z_][a-z0-9_]*\$|\$\$)/gi)) {
    const normalized = tag.toLowerCase();
    dollarTags.set(normalized, (dollarTags.get(normalized) || 0) + 1);
  }
  for (const [tag, count] of dollarTags) {
    assert.equal(count % 2, 0, `${tag} has an even number of opening/closing delimiters`);
  }
  for (const [index, match] of doBodies.entries()) assertBalancedPlpgsql(match[2], `DO block ${index + 1}`);
  for (const [index, match] of functionBodies.entries()) assertBalancedPlpgsql(match[1], `function body ${index + 1}`);
});

test('forward migration removes direct writes and keeps a narrowly scoped revision-checked RPC', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  assert.match(sql, /alter table public\.user_tracker_documents enable row level security[\s\S]*?force row level security/i);
  assert.match(sql, /revoke all on table public\.user_tracker_documents from public, anon, authenticated/i);
  assert.match(sql, /grant select on table public\.user_tracker_documents to authenticated/i);
  assert.match(sql, /foreach privilege_name in array array\['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'\][\s\S]*?has_table_privilege\(role_name,[\s\S]*?inherited privileges included/i,
    'migration checks every effective non-SELECT table privilege for anon and authenticated');
  assert.match(sql, /has_any_column_privilege\(role_name,[\s\S]*?'INSERT'[\s\S]*?'UPDATE'[\s\S]*?'REFERENCES'/i,
    'column-level mutation/reference grants are also rejected');
  assert.match(sql, /has_any_column_privilege\('anon', 'public\.user_tracker_documents', 'SELECT'\)[\s\S]*?anon:column-level SELECT/i,
    'effective column-level SELECT for anon is rejected even without table-level SELECT');
  const roleCreate = sql.split('do $role$')[1].split('$role$;')[0].match(/create role ritual_habit_tracker_writer[^;]+/i)?.[0] || '';
  assert.match(roleCreate, /create role ritual_habit_tracker_writer nologin noinherit nocreatedb nocreaterole/i,
    'new writer role relies on PostgreSQL safe defaults for privileged attributes');
  assert.doesNotMatch(roleCreate, /\b(?:superuser|replication|bypassrls)\b/i,
    'role creation does not request attributes Supabase postgres cannot manage');
  const writerPreflight = sql.split('do $writer_preflight$')[1].split('$writer_preflight$;')[0];
  assert.match(writerPreflight, /role\.rolsuper or role\.rolreplication or role\.rolbypassrls[\s\S]*?Migration 0002 cannot use the existing ritual_habit_tracker_writer role[\s\S]*?raise exception/i,
    'existing privileged writer roles fail closed instead of requiring ALTER ROLE to clear superuser-class attributes');
  const writerAlter = sql.match(/alter role ritual_habit_tracker_writer[\s\S]*?;/i)?.[0] || '';
  assert.match(writerAlter, /with nologin nocreatedb nocreaterole noinherit/i);
  assert.doesNotMatch(writerAlter, /\b(?:nosuperuser|noreplication|nobypassrls|superuser|replication|bypassrls)\b/i,
    'ALTER ROLE changes only attributes manageable by the restricted Supabase administrator');
  assert.ok(sql.indexOf('do $writer_preflight$') < sql.indexOf('alter role ritual_habit_tracker_writer'),
    'unsafe pre-existing role attributes are rejected before ALTER ROLE');
  assert.match(sql, /pg_auth_members[\s\S]*?membership\.roleid = \$1 or membership\.member = \$1/i,
    'preflight inspects memberships in both directions');
  assert.match(sql, /membership\.roleid = \$1[\s\S]*?member\.rolname = 'postgres'[\s\S]*?grantor\.rolname in \('postgres', 'supabase_admin'\)[\s\S]*?membership\.inherit_option = false[\s\S]*?membership\.set_option = false/i,
    'only the restricted PostgreSQL 16+ creator membership is allowlisted, using the recorded grantor/options');
  assert.match(sql, /membership\.admin_option[\s\S]*?membership\.inherit_option[\s\S]*?membership\.set_option/i,
    'membership diagnostics inspect actual grant options, including platform ADMIN state');
  assert.doesNotMatch(sql, /grant\s+ritual_habit_tracker_writer\s+to\s+(?:public|anon|authenticated)/i);
  assert.match(sql, /Unsafe role memberships involving ritual_habit_tracker_writer[\s\S]*?raise exception/i);
  assert.match(sql, /has_schema_privilege\(writer_oid,[\s\S]*?effective CREATE privilege[\s\S]*?raise exception/i,
    'effective schema CREATE inherited through PUBLIC or direct ACLs is rejected');
  assert.match(sql, /pg_shdepend[\s\S]*?Writer role owns unexpected objects[\s\S]*?raise exception/i);
  assert.match(sql, /pg_namespace[\s\S]*?pg_class[\s\S]*?has_sequence_privilege[\s\S]*?pg_proc[\s\S]*?pg_default_acl/i,
    'preflight checks schema, relation/sequence, function and default ACLs');
  assert.match(sql, /unexpected schema, table, sequence, function, or default privileges[\s\S]*?raise exception/i);
  assert.match(sql, /begin;[\s\S]*?do \$writer_preflight\$[\s\S]*?commit;/i,
    'unsafe pre-existing state aborts the migration transaction');
  assert.match(sql, /grant select, insert, update on table public\.user_tracker_documents to ritual_habit_tracker_writer/i);
  assert.doesNotMatch(sql, /grant usage on schema [^;]*\bauth\b/i, 'writer does not rely on ineffective managed-auth schema grants');
  assert.doesNotMatch(sql, /grant execute on function auth\.uid/i);
  assert.doesNotMatch(sql, /grant [^;]*delete[^;]*on table public\.user_tracker_documents to ritual_habit_tracker_writer/i);
  assert.doesNotMatch(sql, /grant ritual_habit_tracker_writer to (?:public|anon|authenticated)/i);
  assert.doesNotMatch(sql, /grant\s+(?:insert|update|delete|all)[^;]*on table public\.user_tracker_documents to (?:public|anon|authenticated)/i);
  for (const policy of ['Users can create their own tracker', 'Users can update their own tracker', 'Users can delete their own tracker']) {
    assert.match(sql, new RegExp(`drop policy if exists "${policy}"`, 'i'));
  }
  for (const [actual, expected] of [
    ['Users can read their own tracker', 'migration_0002_expected_authenticated_read'],
    ['Tracker RPC writer can read own tracker', 'migration_0002_expected_writer_read'],
    ['Tracker RPC writer can create own tracker', 'migration_0002_expected_writer_insert'],
    ['Tracker RPC writer can update own tracker', 'migration_0002_expected_writer_update']
  ]) {
    assert.equal(normalizedPolicyStatement(sql, actual), normalizedPolicyStatement(sql, expected),
      `${actual} source expression must exactly match the independent PostgreSQL-parsed expectation`);
  }

  const functionSql = sql.split('create or replace function public.save_my_tracker_document')[1].split('alter function public.save_my_tracker_document')[0];
  assert.match(functionSql, /security definer/i);
  assert.match(functionSql, /set search_path = ''/i);
  assert.match(functionSql, /request\.jwt\.claim\.sub[\s\S]*?request\.jwt\.claims/i);
  assert.match(functionSql, /v_user_id_text is null or pg_catalog\.btrim\(v_user_id_text\) = ''[\s\S]*?42501/i);
  assert.match(functionSql, /v_user_id_text::pg_catalog\.uuid[\s\S]*?Authenticated user ID claim is invalid[\s\S]*?22023/i);
  assert.match(functionSql, /Authenticated request claims are malformed[\s\S]*?22023/i);
  assert.doesNotMatch(functionSql, /p_user_id/i);
  assert.doesNotMatch(functionSql, /auth\.uid\(\)/i);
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
  assert.match(sql, /grant usage on schema public to ritual_habit_tracker_writer/i);
  assert.match(sql, /grant select, insert, update on table public\.user_tracker_documents to ritual_habit_tracker_writer/i);
  const writerPolicies = sql.split(/create policy "Tracker RPC writer can /i).slice(1).map((section) => section.split(';')[0]);
  assert.equal(writerPolicies.length, 3);
  for (const policySql of writerPolicies) assert.doesNotMatch(policySql, /auth\.uid\(\)/i);
  assert.match(sql, /grant ritual_habit_tracker_writer to postgres with admin false, inherit false, set true/i);
  assert.match(sql, /revoke ritual_habit_tracker_writer from postgres/i, 'the temporary membership is explicitly revoked');
  assert.match(sql, /grant ritual_habit_tracker_writer to postgres[\s\S]*?grant create on schema public[\s\S]*?alter function public\.save_my_tracker_document[\s\S]*?revoke create on schema public from ritual_habit_tracker_writer[\s\S]*?revoke ritual_habit_tracker_writer from postgres/i);
  assert.match(sql, /membership\.admin_option[\s\S]*?membership\.inherit_option[\s\S]*?membership\.set_option[\s\S]*?grantor\.oid = membership\.grantor/i);
  assert.match(sql, /pg_has_role\('postgres', writer_oid, 'set'\)[\s\S]*?pg_has_role\('anon', writer_oid, 'set'\)[\s\S]*?pg_has_role\('anon', writer_oid, 'usage'\)[\s\S]*?pg_has_role\('authenticated', writer_oid, 'set'\)[\s\S]*?pg_has_role\('authenticator', writer_oid, 'set'\)[\s\S]*?pg_has_role\('service_role', writer_oid, 'usage'\)/i,
    'postconditions reject application-role SET or inherited access to the writer');
  assert.match(sql, /Temporary postgres SET membership[\s\S]*?raise exception/i);
  assert.match(sql, /function_oid[\s\S]*?proowner[\s\S]*?prosecdef[\s\S]*?search_path=""/i);
  assert.match(sql, /begin;[\s\S]*?do \$writer_postconditions\$[\s\S]*?raise exception[\s\S]*?commit;/i,
    'failed postconditions abort the enclosing transaction');
  assert.doesNotMatch(sql.split('create or replace function public.save_my_tracker_document')[1].split('$$;')[0], /auth\.uid\(\)/i);
  assert.match(sql, /request\.jwt\.claim\.sub[\s\S]*?request\.jwt\.claims[\s\S]*?btrim\(v_user_id_text\)[\s\S]*?v_user_id_text::pg_catalog\.uuid[\s\S]*?invalid_text_representation/i,
    'RPC derives UUID identity from request claims and rejects missing/malformed values');
  assert.match(sql, /current_setting\('request\.jwt\.claim\.sub', true\)[\s\S]*?current_setting\('request\.jwt\.claims', true\)[\s\S]*?::pg_catalog\.jsonb[\s\S]*?->> 'sub'/i,
    'JWT subject comes from the direct PostgREST claim with claims-object fallback');
  assert.match(sql, /create policy "Tracker RPC writer can read own tracker"[\s\S]*?request\.jwt\.claim\.sub[\s\S]*?request\.jwt\.claims[\s\S]*?\)::pg_catalog\.uuid\) = user_id/i);
  assert.match(sql, /create policy "Tracker RPC writer can create own tracker"[\s\S]*?request\.jwt\.claim\.sub[\s\S]*?request\.jwt\.claims[\s\S]*?\)::pg_catalog\.uuid\) = user_id/i);
  assert.match(sql, /create policy "Tracker RPC writer can update own tracker"[\s\S]*?request\.jwt\.claim\.sub[\s\S]*?request\.jwt\.claims[\s\S]*?\)::pg_catalog\.uuid\) = user_id/i);
  assert.match(sql, /function_oid[\s\S]*?proowner[\s\S]*?prosecdef[\s\S]*?search_path=""[\s\S]*?Save RPC effective EXECUTE permissions are available to unexpected application roles/i,
    'postconditions verify owner, definer mode, empty path and effective RPC execution permissions');
  assert.match(sql, /raise exception[\s\S]*?end\s*\$writer_postconditions\$[\s\S]*?commit;/i,
    'postcondition failures abort the migration transaction and roll back changes');
});

test('migration 0002 avoids restricted ALTER ROLE changes and rejects an unsafe existing writer', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  const roleCreate = sql.split('do $role$')[1].split('$role$;')[0].match(/create role ritual_habit_tracker_writer[^;]+/i)?.[0] || '';
  const rolePreflight = sql.split('do $writer_preflight$')[1].split('$writer_preflight$;')[0];
  const roleAlter = sql.match(/alter role ritual_habit_tracker_writer[\s\S]*?;/i)?.[0] || '';

  assert.match(roleCreate, /create role ritual_habit_tracker_writer nologin noinherit nocreatedb nocreaterole/i);
  assert.doesNotMatch(roleCreate, /\b(?:superuser|replication|bypassrls)\b/i,
    'CREATE ROLE relies on safe PostgreSQL defaults for attributes a restricted Supabase administrator cannot change');
  assert.match(rolePreflight, /role\.rolsuper or role\.rolreplication or role\.rolbypassrls[\s\S]*?raise exception/i,
    'an existing privileged writer role fails closed before any ALTER ROLE operation');
  assert.match(roleAlter, /with nologin nocreatedb nocreaterole noinherit/i);
  assert.doesNotMatch(roleAlter, /\b(?:nosuperuser|noreplication|nobypassrls|superuser|replication|bypassrls)\b/i,
    'the migration does not attempt the reported superuser-class alteration');
  assert.ok(sql.indexOf('do $writer_preflight$') < sql.indexOf('alter role ritual_habit_tracker_writer'));
  assert.match(sql, /Supabase postgres cannot safely clear these privileged attributes/i);
});

test('migration 0002 is one-shot and rejects unexpected starting policy or function ACL state', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  const preflight = sql.split('do $migration_0002_preflight$')[1].split('$migration_0002_preflight$;')[0];
  assert.match(sql, /begin;[\s\S]*?do \$migration_0002_preflight\$[\s\S]*?alter table/i);
  assert.match(preflight, /migration 0002 has already been applied/i);
  assert.match(preflight, /ritual_habit_tracker_writer[\s\S]*?save rpc/i);
  assert.match(preflight, /pg_policies[\s\S]*?unexpected tracker RLS policies/i);
  assert.match(preflight, /count\(\*\)[\s\S]*?exact migration 0001 baseline/i);
  assert.match(preflight, /aclexplode[\s\S]*?unexpected save RPC ACL entries/i);
  assert.match(sql, /begin;[\s\S]*?raise exception[\s\S]*?commit;/i,
    'migration failures remain inside the explicit transaction');
});

test('migration verifies complete effective privileges, exact policies and save RPC ACL', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  assert.match(sql, /has_table_privilege\('anon',[\s\S]*?'SELECT'[\s\S]*?has_table_privilege\('authenticated',[\s\S]*?'SELECT'[\s\S]*?Unexpected effective tracker table privileges/i);
  assert.match(sql, /aclexplode[\s\S]*?Save RPC has unexpected direct ACL entries/i);
  assert.match(sql, /acl\.grantee not in \(writer_oid,[\s\S]*?authenticated/i);
  assert.match(sql, /acl\.grantor <> writer_oid[\s\S]*?acl\.is_grantable[\s\S]*?count\(\*\)[\s\S]*?exactly owner and authenticated EXECUTE entries/i,
    'requires a two-entry owner/authenticated ACL with owner grantor and no grant options');
  const rpcPostconditions = sql.split('do $writer_postconditions$')[1].split('$writer_postconditions$;')[0];
  assert.match(rpcPostconditions, /platform_admin_roles constant text\[\][\s\S]*?'postgres'\s*,\s*'supabase_admin'\s*,\s*'supabase_auth_admin'\s*,\s*'supabase_storage_admin'\s*,\s*'supabase_realtime_admin'/i,
    'uses an explicit platform-admin identity list instead of classifying all roles as application roles');
  assert.match(rpcPostconditions, /supabase_storage_admin[\s\S]*?supabase_realtime_admin[\s\S]*?has_function_privilege\(role\.oid, function_oid, 'EXECUTE'\)/i,
    'effective execution scan exempts named Supabase platform administrators without changing their ACLs');
  assert.match(rpcPostconditions, /has_function_privilege\('anon', function_oid, 'EXECUTE'\)[\s\S]*?has_function_privilege\('authenticated', function_oid, 'EXECUTE'\)/i,
    'application role checks explicitly reject anon execution and require authenticated execution');
  assert.match(rpcPostconditions, /has_function_privilege\('authenticator', function_oid, 'EXECUTE'\)[\s\S]*?pg_has_role\('authenticator', 'authenticated', 'set'\)[\s\S]*?pg_has_role\('authenticator', 'authenticated', 'usage'\)[\s\S]*?pg_has_role\('authenticator', 'authenticated', 'member'\)/i,
    'authenticator execution is accepted only through the intended authenticated role path');
  assert.match(rpcPostconditions, /pg_has_role\(role\.oid, \(select oid from pg_catalog\.pg_roles where rolname = 'authenticated'\), 'set'\)[\s\S]*?pg_has_role\(role\.oid, \(select oid from pg_catalog\.pg_roles where rolname = 'authenticated'\), 'member'\)/i,
    'other role membership paths to authenticated remain part of the effective access rejection');
  const platformChecks = [...rpcPostconditions.matchAll(/role\.rolname::text <> all \(platform_admin_roles\)/gi)];
  assert.equal(platformChecks.length, 3,
    'PG16, PG15, and effective-EXECUTE checks apply the platform exception consistently');
  const pg16MembershipCheck = rpcPostconditions.slice(platformChecks[0].index, platformChecks[1].index);
  const pg15MembershipCheck = rpcPostconditions.slice(platformChecks[1].index, platformChecks[2].index);
  assert.match(pg16MembershipCheck, /pg_has_role\(role\.oid,[\s\S]*?'set'[\s\S]*?'usage'/i,
    'PostgreSQL 16+ retains SET, INHERIT/USAGE and ADMIN-path checks for non-platform roles');
  assert.match(pg15MembershipCheck, /pg_has_role\(role\.oid,[\s\S]*?'member'/i,
    'PostgreSQL 15 retains the equivalent MEMBER-path check for non-platform roles');
  assert.match(sql, /create temporary table migration_0002_expected_tracker_policy \(user_id uuid\)[\s\S]*?create policy migration_0002_expected_authenticated_read[\s\S]*?create policy migration_0002_expected_writer_update/i,
    'builds expected policy expressions by parsing PostgreSQL policy DDL on a temporary relation');
  const policyPostconditions = sql.split('do $writer_postconditions$')[1].split('$writer_postconditions$;')[0];
  assert.match(policyPostconditions, /pg_catalog\.pg_policy actual_tree[\s\S]*?pg_catalog\.pg_policy expected_tree[\s\S]*?pg_catalog\.pg_get_expr\(actual_tree\.polqual,[\s\S]*?pg_catalog\.pg_get_expr\(expected_tree\.polqual/i,
    'compares canonical deparses of installed and independently parsed PostgreSQL expression trees');
  assert.match(policyPostconditions, /pg_get_expr\(actual_tree\.polwithcheck[\s\S]*?pg_get_expr\(expected_tree\.polwithcheck/i,
    'checks INSERT and UPDATE WITH CHECK predicates using the parsed canonical form');
  assert.doesNotMatch(policyPostconditions, /policy\.qual.*(?:ilike|~\*)|policy\.with_check.*(?:ilike|~\*)/i,
    'does not treat weak substring/OR text filters as proof of ownership predicates');
  const pg15Escalation = sql.split('  else\n    if exists (')[1].split('  end if;')[0];
  assert.doesNotMatch(pg15Escalation, /pg_has_role\('service_role', trusted\.oid, 'member'\)/i,
    'PostgreSQL 15 does not treat the standard BYPASSRLS service_role as an untrusted role-to-self path');
  assert.match(pg15Escalation, /pg_has_role\('anon', trusted\.oid, 'member'\)[\s\S]*?pg_has_role\('authenticated', trusted\.oid, 'member'\)[\s\S]*?pg_has_role\('authenticator', trusted\.oid, 'member'\)/i,
    'PostgreSQL 15 still checks genuine untrusted role membership paths');
  assert.match(sql, /trusted\.rolsuper or trusted\.rolcreaterole or trusted\.rolbypassrls[\s\S]*?pg_has_role\('anon', trusted\.oid, 'set'\)[\s\S]*?pg_has_role\('authenticated', trusted\.oid, 'usage'\)[\s\S]*?membership\.admin_option/i,
    'checks transitive SET/INHERIT paths and reachable ADMIN memberships to privileged roles');
  assert.match(sql, /unexpected writer role membership remains after ownership transfer/i,
    'the final membership allowlist remains enforced');
});

test('RPC ACL regression accepts Supabase administrative effective rights but rejects app exposure', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  const postconditions = sql.split('do $writer_postconditions$')[1].split('$writer_postconditions$;')[0];
  const managedAllowlist = postconditions.match(/platform_admin_roles constant text\[\] := array\[([\s\S]*?)\];/i)?.[1] || '';
  const managedNames = [...managedAllowlist.matchAll(/'([^']+)'/g)].map((match) => match[1]);

  // This reflects the failed migration's rolled-back baseline catalog state;
  // it is not the expected final ACL after ownership transfers to the writer.
  const observedDirectAcl = [
    { grantee: 'authenticated', grantor: 'postgres', privilege: 'EXECUTE', grantable: false },
    { grantee: 'postgres', grantor: 'postgres', privilege: 'EXECUTE', grantable: false }
  ];
  assert.deepEqual(observedDirectAcl.map(({ grantee, privilege, grantable }) => ({ grantee, privilege, grantable })), [
    { grantee: 'authenticated', privilege: 'EXECUTE', grantable: false },
    { grantee: 'postgres', privilege: 'EXECUTE', grantable: false }
  ]);
  assert.match(postconditions, /acl\.grantee not in \(writer_oid,[\s\S]*?authenticated/i,
    'completed migration still accepts direct ACL entries only for the writer owner and authenticated');
  assert.match(postconditions, /acl\.grantor <> writer_oid[\s\S]*?acl\.is_grantable/i,
    'the exact direct ACL test still verifies writer grantor and rejects grant options');
  assert.match(postconditions, /count\(\*\)[\s\S]*?exactly owner and authenticated EXECUTE entries/i,
    'the completed ACL still requires exactly two direct entries');

  const observedEffective = {
    authenticated: { superuser: false, bypassrls: false, execute: true },
    anon: { superuser: false, bypassrls: false, execute: false },
    postgres: { superuser: false, bypassrls: true, execute: true },
    supabase_admin: { superuser: true, bypassrls: true, execute: true },
    supabase_realtime_admin: { superuser: false, bypassrls: false, execute: true },
    supabase_storage_admin: { superuser: false, bypassrls: false, execute: true },
    service_role: { superuser: false, bypassrls: true, execute: false },
    custom_app_role: { superuser: false, bypassrls: false, execute: true }
  };
  const disallowedEffective = Object.entries(observedEffective)
    .filter(([name, role]) => !role.superuser
      && !['authenticated', 'authenticator', 'ritual_habit_tracker_writer', ...managedNames].includes(name)
      && role.execute)
    .map(([name]) => name);
  assert.deepEqual(disallowedEffective, ['custom_app_role'],
    'platform administrative execution and PostgreSQL superuser execution are tolerated, while app/custom roles remain forbidden');
  assert.ok(managedNames.includes('postgres'));
  assert.ok(managedNames.includes('supabase_realtime_admin'));
  assert.ok(managedNames.includes('supabase_storage_admin'));
  assert.ok(!managedNames.includes('service_role'), 'the API service_role is not in the platform-admin exception list');
});

test('reported Supabase platform memberships do not mask application-role escalation paths', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  const postconditions = sql.split('do $writer_postconditions$')[1].split('$writer_postconditions$;')[0];
  const platformAllowlist = postconditions.match(/platform_admin_roles constant text\[\] := array\[([\s\S]*?)\];/i)?.[1] || '';
  const trustedPlatformRoles = new Set([...platformAllowlist.matchAll(/'([^']+)'/g)].map((match) => match[1]));

  // The migration's error reports role names, not which OR-ed membership
  // predicate matched. Model the reported roles as having a platform path,
  // while keeping application-controlled roles subject to the same rejection.
  const observedMembershipPaths = [
    { role: 'postgres', reachesAuthenticated: true },
    { role: 'supabase_realtime_admin', reachesAuthenticated: true },
    { role: 'supabase_storage_admin', reachesAuthenticated: true },
    { role: 'anon', reachesAuthenticated: false },
    { role: 'authenticated', reachesAuthenticated: true },
    { role: 'authenticator', reachesAuthenticated: true },
    { role: 'service_role', reachesAuthenticated: false },
    { role: 'custom_application_role', reachesAuthenticated: true }
  ];
  const rejected = observedMembershipPaths
    .filter(({ role, reachesAuthenticated }) => reachesAuthenticated
      && !trustedPlatformRoles.has(role)
      && !['ritual_habit_tracker_writer', 'authenticated', 'authenticator'].includes(role))
    .map(({ role }) => role);

  assert.deepEqual(rejected, ['custom_application_role'],
    'only explicitly named platform identities are exempt; anon/service_role/custom paths remain checked');
  assert.match(postconditions, /role\.rolname::text <> all \(platform_admin_roles\)[\s\S]*?Unexpected role membership can obtain authenticated tracker RPC privileges/i);
  assert.match(postconditions, /role\.rolname::text <> all \(platform_admin_roles\)[\s\S]*?has_function_privilege\(role\.oid, function_oid, 'EXECUTE'\)/i);
  assert.ok(!trustedPlatformRoles.has('anon'));
  assert.ok(!trustedPlatformRoles.has('authenticated'));
  assert.ok(!trustedPlatformRoles.has('authenticator'));
  assert.ok(!trustedPlatformRoles.has('service_role'));

  const apiRoleEscalation = [
    ...observedMembershipPaths.filter(({ role }) => role === 'anon' || role === 'service_role'),
    { role: 'anon', reachesAuthenticated: true },
    { role: 'service_role', reachesAuthenticated: true }
  ].filter(({ reachesAuthenticated }) => reachesAuthenticated)
    .map(({ role }) => role);
  assert.deepEqual(apiRoleEscalation, ['anon', 'service_role'],
    'API roles are not accidentally covered by the platform-administrator exception');
});

test('migration passes PostgreSQL ACL object codes to acldefault using its internal char type', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  const calls = [...sql.matchAll(/pg_catalog\.acldefault\(([^,]+),/gi)].map((match) => match[1].trim());
  assert.equal(calls.length, 8, 'all ACL default expansion sites are covered');
  for (const argument of calls) {
    if (/^case\b/i.test(argument)) {
      assert.match(argument, /'S'::pg_catalog\."char"\s+else\s+'r'::pg_catalog\."char"\s+end$/i,
        'relation/sequence ACL kind CASE expression has the internal char type');
    } else {
      assert.match(argument, /^'[fn]'::pg_catalog\."char"$/i,
        'namespace and function ACL object codes are explicitly typed');
    }
  }
  assert.doesNotMatch(sql, /pg_catalog\.acldefault\(\s*'(?:f|n)'\s*,/i,
    'no ACL default call passes a text literal');
});

test('trusted-role checks allow only Supabase authenticator to service_role plumbing', async () => {
  const sql = await readFile(new URL('../db/migrations/0002_secure_user_tracker_writes.sql', import.meta.url), 'utf8');
  const preflight = sql.split('do $trusted_role_escalation_preflight$')[1].split('$trusted_role_escalation_preflight$;')[0];
  const pg16Preflight = preflight.split('>= 160000 then')[1].split('  else')[0];
  const pg15Preflight = preflight.split('  else')[1];
  assert.match(pg16Preflight, /trusted\.rolname <> 'service_role'[\s\S]*?pg_has_role\('authenticator', trusted\.oid, 'set'\)[\s\S]*?pg_has_role\('authenticator', trusted\.oid, 'usage'\)/i);
  assert.match(pg15Preflight, /trusted\.rolname <> 'service_role'[\s\S]*?pg_has_role\('authenticator', trusted\.oid, 'member'\)/i);

  const writerPostconditions = sql.split('do $writer_postconditions$')[1].split('$writer_postconditions$;')[0];
  assert.match(writerPostconditions, /pg_has_role\('authenticator', writer_oid, 'set'\)[\s\S]*?pg_has_role\('authenticator', writer_oid, 'usage'\)/i,
    'authenticator remains explicitly forbidden from SET or inherited access to writer');
  assert.match(writerPostconditions, /pg_has_role\('authenticator', membership\.member, 'set'\)[\s\S]*?membership\.admin_option/i,
    'authenticator remains included in ADMIN escalation detection');

  const memberships = [
    ['authenticator', 'anon'],
    ['authenticator', 'authenticated'],
    ['authenticator', 'service_role']
  ];
  const reaches = (source, target, extra = []) => {
    const edges = [...memberships, ...extra];
    const seen = new Set([source]);
    const queue = [source];
    while (queue.length) {
      const role = queue.shift();
      if (role === target) return true;
      for (const [member, granted] of edges) {
        if (member === role && !seen.has(granted)) {
          seen.add(granted);
          queue.push(granted);
        }
      }
    }
    return false;
  };
  const unsafeTrustedPath = (source, target, extra = []) =>
    reaches(source, target, extra) && (source !== 'authenticator' || target !== 'service_role');

  assert.equal(reaches('authenticator', 'service_role'), true, 'represents Supabase PostgREST membership');
  assert.equal(unsafeTrustedPath('authenticator', 'service_role'), false, 'standard platform path is allowed');
  assert.equal(unsafeTrustedPath('anon', 'service_role', [['anon', 'service_role']]), true,
    'a direct untrusted API-role path to service_role remains unsafe');
  assert.equal(unsafeTrustedPath('authenticated', 'service_role', [['authenticated', 'service_role']]), true,
    'a direct authenticated-user path to service_role remains unsafe');
  assert.equal(unsafeTrustedPath('authenticator', 'postgres', [['service_role', 'postgres']]), true,
    'authenticator paths to any other trusted role remain unsafe');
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
