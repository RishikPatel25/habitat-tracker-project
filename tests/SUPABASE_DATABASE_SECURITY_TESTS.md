# Supabase database security test plan

The Node tests in this repository inspect migration source and mock PostgREST
responses. They do **not** prove that PostgreSQL installed the grants, RLS
policies, function owner, or function body correctly. Run the checks below only
against a disposable local Supabase instance or a dedicated disposable test
project with synthetic accounts. Never point this plan at production or real
user data.

The tracker baseline migration in this repository is
`db/migrations/0001_user_tracker_documents.sql`. Apply that baseline before
migration 0002.

Migration 0002 is a forward, one-time migration. It first requires the exact
migration 0001 policy/function-ACL baseline and refuses a rerun (including the
completed state where the writer already owns the RPC). Do not paste it a
second time to “retry” a successful run. A failed run should roll back because
the migration uses an explicit transaction; confirm catalog state before
retrying after any failure. Extra policies, grants, or memberships must be
reviewed and corrected deliberately rather than automatically removed.

The migration creates the dedicated writer role with only unprivileged role
options and relies on PostgreSQL's defaults (`NOSUPERUSER`, `NOREPLICATION`,
and `NOBYPASSRLS`) for the corresponding privileged attributes. It does not
attempt to alter those attributes later. This is necessary because the
Supabase Dashboard `postgres` role is not a PostgreSQL superuser: PostgreSQL
rejects `ALTER ROLE` against a role that currently has `SUPERUSER`, even if
the requested change is `NOSUPERUSER`. The previous form of this migration
failed at `ALTER ROLE ritual_habit_tracker_writer ... NOSUPERUSER ...` when
the existing custom writer role had `rolsuper = true`.

Migration 0002 now checks an existing writer role's `rolsuper`,
`rolreplication`, and `rolbypassrls` flags before any role alteration. If any
are true, it raises a migration-specific error and the enclosing transaction
rolls back. Do not try to fix this by granting SUPERUSER or changing a
Supabase-managed role. The unsafe custom role must be reviewed and, if needed,
removed/recreated or corrected by an administrator with supported authority
before retrying. If Supabase does not permit that operation for the project,
stop and contact Supabase support; this migration intentionally fails closed.
PostgreSQL's role-alteration restrictions are documented in the
[PostgreSQL 15 ALTER ROLE reference](https://www.postgresql.org/docs/15/sql-alterrole.html)
and [Supabase's superuser-role guidance](https://supabase.com/docs/guides/database/postgres/roles-superuser).

Use the project's public/anon key plus access tokens for two synthetic users.
Keep any test credentials in the test runner's environment; do not commit them
or add a service-role key to frontend configuration.

## Required database checks

1. Apply migrations `0001` and `0002` to the disposable database. Confirm RLS is
   enabled and forced, `authenticated` has SELECT only, anon has no table
   access, and PUBLIC/anon/authenticated have no direct or inherited
   INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER privileges. Also verify
   anon has no effective column-level SELECT grant (the migration checks this
   separately because a column grant need not appear as table-level SELECT).
2. As User A, call `save_my_tracker_document` with expected revision `0`; verify
   the returned row belongs to A and has revision `1`. Read it through
   PostgREST. Verify User B cannot read it.
3. As User A, save using the current revision and verify it increments by one.
   Retry using the stale revision and verify SQLSTATE `40001` / revision conflict
   without changing the row.
4. From concurrent requests for the same user and same expected revision, verify
   exactly one write succeeds and the other receives a revision conflict. Then
   verify the app's merge-and-retry flow can save at the new revision.
5. With User A's JWT, attempt direct INSERT, UPDATE, and DELETE through
   PostgREST; all must be rejected. Attempt to insert or update a row with User
   B's `user_id`; it must also be rejected. The save RPC has no user ID argument;
   submit a document containing a forged `user_id` field and verify the row key
   and returned row still belong to A. Seed distinct rows for A and B, then save
   as A using a document containing B's ID and sentinel data. Verify A's own
   row changes while B's row and revision remain unchanged. As User A, issue a
   SELECT filtered to B's `user_id` and confirm it returns zero rows; then try
   the save RPC with B's ID/sentinel data and confirm B's row and revision stay
   unchanged. Direct table UPDATE by A should also fail because A has no UPDATE
   table privilege. Verify B can still read their unchanged row. Repeat the
   forged-document save after A has an existing row to cover both insert and
   update paths. These are database/API isolation tests, not source assertions.
6. Without a user JWT, attempt the save RPC and direct table mutations; verify
   they are rejected. Exercise invalid root values and malformed known snapshot
   containers through the RPC and verify the stored row/revision is unchanged.
   In a database-only transaction or test harness, call the RPC with the direct
   subject claim absent and then with an invalid UUID; both must fail. Repeat
   with the subject supplied only through `request.jwt.claims` to verify the
   fallback path. These claim overrides are test-only and must not be exposed
   through an application endpoint.
7. In the disposable project only, delete synthetic User A through the Auth
   Admin API and verify the FK cascade removes A's tracker row while User B's
   row remains. There is intentionally no tracker-delete RPC or frontend
   deletion method in this change.

## Writer-role catalog verification

PostgreSQL 15 has only `admin_option` in `pg_auth_members`; its role inquiry
uses `pg_has_role(..., 'MEMBER'/'USAGE')`. PostgreSQL 16+ adds
`inherit_option` and `set_option`, and supports `pg_has_role(..., 'SET')`.
Use the version-appropriate query below; do not run the PG16+ query on PG15.

Supabase uses `authenticator` as PostgREST's connection role and grants it
membership in `anon`, `authenticated`, and `service_role` ([Supabase role
documentation](https://supabase.com/docs/guides/database/postgres/roles),
[membership details](https://supabase.com/kb/troubleshooting/cant-revoke-a-role-membership-granted-by-supabase_admin-d08922)).
Because `service_role` is a trusted BYPASSRLS role, the migration allows only
the standard `authenticator` → `service_role` path in the broad trusted-target
check. It still rejects `anon` or `authenticated` paths to trusted roles and
still checks whether `authenticator` can reach the writer role or an ADMIN
membership capable of granting writer access. The writer path queries below
must return false for all listed API roles, including `authenticator`.

Migration `0002` now fails and rolls back if the dedicated role has an
unexpected role membership, owns an object other than the save function, or
has unexpected direct/default ACLs. PostgreSQL 16+ may retain the platform
creator membership where `postgres` is a member of the writer role, granted by
`postgres` or `supabase_admin`, with `SET` and `INHERIT` false. The `ADMIN`
option may be true for that platform-managed row. The migration must not alter
that platform grant. It temporarily adds a separate `postgres` membership with
`SET` enabled for ownership transfer, revokes that temporary grant and the
temporary schema CREATE grant, then checks the exact final membership state.
Application roles must have neither SET nor inherited/USAGE access to the
writer.

If the migration fails, do not remove grants automatically: inspect the named
state in the disposable database, clean up only grants known to be unsafe, then
rerun the migration. Test both a fresh role and a deliberately misconfigured
pre-existing role in disposable databases. A failure within the migration's
explicit `BEGIN`/`COMMIT` transaction should leave no partial migration DDL;
confirm that by comparing catalog state before and after the failed run.

Run these catalog checks after applying migrations. They verify effective
database state; the Node source assertions do not.

```sql
-- Role attributes must be least-privileged.
select rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
       rolinherit, rolreplication, rolbypassrls
from pg_catalog.pg_roles
where rolname = 'ritual_habit_tracker_writer';

-- PostgreSQL 16+: review membership grantor/options. The only row allowed to
-- remain is postgres -> writer, granted by postgres or supabase_admin, with
-- SET and INHERIT false (ADMIN may be true).
select member.rolname as member, granted.rolname as granted_role,
       grantor.rolname as grantor, membership.admin_option,
       membership.inherit_option, membership.set_option
from pg_catalog.pg_auth_members membership
join pg_catalog.pg_roles member on member.oid = membership.member
join pg_catalog.pg_roles granted on granted.oid = membership.roleid
join pg_catalog.pg_roles grantor on grantor.oid = membership.grantor
where member.rolname = 'ritual_habit_tracker_writer'
   or granted.rolname = 'ritual_habit_tracker_writer';

-- PostgreSQL 15 alternative (inherit_option and set_option are unavailable).
select member.rolname as member, granted.rolname as granted_role,
       grantor.rolname as grantor, membership.admin_option
from pg_catalog.pg_auth_members membership
join pg_catalog.pg_roles member on member.oid = membership.member
join pg_catalog.pg_roles granted on granted.oid = membership.roleid
join pg_catalog.pg_roles grantor on grantor.oid = membership.grantor
where member.rolname = 'ritual_habit_tracker_writer'
   or granted.rolname = 'ritual_habit_tracker_writer';

-- Confirm no API role can SET or inherit writer privileges (PG16+).
select role_name,
       pg_catalog.pg_has_role(role_name, 'ritual_habit_tracker_writer', 'set') as can_set,
       pg_catalog.pg_has_role(role_name, 'ritual_habit_tracker_writer', 'usage') as inherits
from (values ('anon'), ('authenticated'), ('authenticator'), ('service_role')) as app(role_name);

-- PostgreSQL 15 alternative: MEMBER represents direct/indirect SET ROLE
-- membership under pre-16 semantics.
select role_name,
       pg_catalog.pg_has_role(role_name, 'ritual_habit_tracker_writer', 'member') as can_set,
       pg_catalog.pg_has_role(role_name, 'ritual_habit_tracker_writer', 'usage') as inherits
from (values ('anon'), ('authenticated'), ('authenticator'), ('service_role')) as app(role_name);

-- Expected owner is the dedicated role; SECURITY DEFINER and empty search_path.
select pg_catalog.pg_get_userbyid(procedure.proowner) as owner,
       procedure.prosecdef as security_definer, procedure.proconfig
from pg_catalog.pg_proc procedure
join pg_catalog.pg_namespace schema on schema.oid = procedure.pronamespace
where schema.nspname = 'public'
  and procedure.proname = 'save_my_tracker_document'
  and procedure.proargtypes = '3802 20'::pg_catalog.oidvector;

-- RLS must be enabled and forced; direct app roles have SELECT only.
select relation.relrowsecurity, relation.relforcerowsecurity,
       has_table_privilege('authenticated', relation.oid, 'SELECT') as auth_select,
       has_table_privilege('authenticated', relation.oid, 'INSERT') as auth_insert,
       has_table_privilege('authenticated', relation.oid, 'UPDATE') as auth_update,
       has_table_privilege('authenticated', relation.oid, 'DELETE') as auth_delete,
       has_table_privilege('authenticated', relation.oid, 'TRUNCATE') as auth_truncate,
       has_table_privilege('authenticated', relation.oid, 'REFERENCES') as auth_references,
       has_table_privilege('authenticated', relation.oid, 'TRIGGER') as auth_trigger,
       has_table_privilege('anon', relation.oid, 'SELECT') as anon_select,
       has_table_privilege('anon', relation.oid, 'INSERT') as anon_insert,
       has_table_privilege('anon', relation.oid, 'UPDATE') as anon_update,
       has_table_privilege('anon', relation.oid, 'DELETE') as anon_delete,
       has_table_privilege('anon', relation.oid, 'TRUNCATE') as anon_truncate,
       has_table_privilege('anon', relation.oid, 'REFERENCES') as anon_references,
       has_table_privilege('anon', relation.oid, 'TRIGGER') as anon_trigger
from pg_catalog.pg_class relation
join pg_catalog.pg_namespace schema on schema.oid = relation.relnamespace
where schema.nspname = 'public' and relation.relname = 'user_tracker_documents';

-- Relation privilege checks do not include column-level grants. anon must have
-- no column SELECT; authenticated column SELECT is expected because it has
-- table-level SELECT. Neither API role may have column write/reference grants.
select role_name,
       has_any_column_privilege(role_name, 'public.user_tracker_documents', 'SELECT') as column_select,
       has_any_column_privilege(role_name, 'public.user_tracker_documents', 'INSERT') as column_insert,
       has_any_column_privilege(role_name, 'public.user_tracker_documents', 'UPDATE') as column_update,
       has_any_column_privilege(role_name, 'public.user_tracker_documents', 'REFERENCES') as column_references
from (values ('anon'), ('authenticated')) as app(role_name);
-- Expected: anon column_select=false; authenticated column_select=true;
-- all INSERT/UPDATE/REFERENCES results are false.

-- Effective API privileges, including inherited role grants. Authenticated
-- SELECT should be true, anon SELECT false, and all remaining results false.
select has_table_privilege('anon', 'public.user_tracker_documents', 'INSERT') as anon_insert,
       has_table_privilege('anon', 'public.user_tracker_documents', 'UPDATE') as anon_update,
       has_table_privilege('anon', 'public.user_tracker_documents', 'DELETE') as anon_delete,
       has_table_privilege('anon', 'public.user_tracker_documents', 'TRUNCATE') as anon_truncate,
       has_table_privilege('anon', 'public.user_tracker_documents', 'REFERENCES') as anon_references,
       has_table_privilege('anon', 'public.user_tracker_documents', 'TRIGGER') as anon_trigger,
       has_table_privilege('authenticated', 'public.user_tracker_documents', 'SELECT') as auth_select,
       has_table_privilege('authenticated', 'public.user_tracker_documents', 'INSERT') as auth_insert,
       has_table_privilege('authenticated', 'public.user_tracker_documents', 'UPDATE') as auth_update,
       has_table_privilege('authenticated', 'public.user_tracker_documents', 'DELETE') as auth_delete,
       has_table_privilege('authenticated', 'public.user_tracker_documents', 'TRUNCATE') as auth_truncate,
       has_table_privilege('authenticated', 'public.user_tracker_documents', 'REFERENCES') as auth_references,
       has_table_privilege('authenticated', 'public.user_tracker_documents', 'TRIGGER') as auth_trigger;

-- The authenticated read policy binds to auth.uid(). Writer policies derive
-- their user_id predicate from request.jwt.claim.sub, falling back to
-- request.jwt.claims ->> 'sub'.
select policyname, permissive, roles, cmd, qual, with_check
from pg_catalog.pg_policies
where schemaname = 'public' and tablename = 'user_tracker_documents';

-- Required application-facing effective permissions: anon and service_role
-- cannot execute; authenticated can. authenticator may be able to execute by
-- switching/inheriting into authenticated, which is the intended PostgREST
-- path; it must not have a direct ACL entry (verified in the next query).
select pg_catalog.has_function_privilege('authenticated',
         'public.save_my_tracker_document(jsonb,bigint)', 'EXECUTE') as authenticated_execute,
       pg_catalog.has_function_privilege('anon',
         'public.save_my_tracker_document(jsonb,bigint)', 'EXECUTE') as anon_execute,
       pg_catalog.has_function_privilege('service_role',
         'public.save_my_tracker_document(jsonb,bigint)', 'EXECUTE') as service_role_execute,
       pg_catalog.has_function_privilege('authenticator',
         'public.save_my_tracker_document(jsonb,bigint)', 'EXECUTE') as authenticator_execute,
       pg_catalog.pg_has_role('authenticator', 'authenticated', 'member') as authenticator_can_assume_authenticated;
-- Expected: authenticated_execute=true, anon_execute=false,
-- service_role_execute=false. authenticator_execute may be true only when it
-- has the expected PostgREST path to authenticated.

-- Inspect the direct ACL independently from effective role privileges. After
-- successful ownership transfer, only writer (owner) and authenticated should
-- appear, both granted by writer, EXECUTE only, with no grant option. A query
-- run after a failed transactional migration may instead show the pre-migration
-- postgres-owned baseline; that is not the expected completed state.
select pg_catalog.pg_get_userbyid(acl.grantee) as grantee,
       pg_catalog.pg_get_userbyid(acl.grantor) as grantor,
       acl.privilege_type, acl.is_grantable
from pg_catalog.pg_proc procedure
join pg_catalog.pg_namespace schema on schema.oid = procedure.pronamespace
cross join lateral pg_catalog.aclexplode(procedure.proacl) acl
where schema.nspname = 'public'
  and procedure.proname = 'save_my_tracker_document'
  and procedure.proargtypes = '3802 20'::pg_catalog.oidvector;

-- Role paths to authenticated must be empty except PostgREST's authenticator.
-- Use MEMBER on PostgreSQL 15 and replace it with SET on PostgreSQL 16+.
select role.rolname
from pg_catalog.pg_roles role
where not role.rolsuper
  and role.rolname not in ('ritual_habit_tracker_writer', 'authenticated', 'authenticator')
  and pg_catalog.pg_has_role(role.oid, 'authenticated', 'member');
-- Expected: no rows.

select role.rolname
from pg_catalog.pg_roles role
join pg_catalog.pg_proc procedure
  on procedure.oid = pg_catalog.to_regprocedure('public.save_my_tracker_document(jsonb,bigint)')
where not role.rolsuper
  and role.rolname not in (
    'ritual_habit_tracker_writer', 'authenticated', 'authenticator',
    'postgres', 'supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin',
    'supabase_realtime_admin', 'supabase_replication_admin', 'supabase_etl_admin',
    'supabase_functions_admin'
  )
  and pg_catalog.has_function_privilege(role.oid, procedure.oid, 'EXECUTE');
-- Expected: no rows. This query intentionally distinguishes effective rights
-- from direct ACLs. Supabase-managed administrative identities (listed above)
-- and PostgreSQL superusers may have effective EXECUTE due to platform or
-- inherent administrative privileges. That does not create a direct ACL
-- grant. Do not revoke or alter their platform-managed privileges.

-- RLS policy set must contain exactly the authenticated SELECT policy and the
-- writer SELECT/INSERT/UPDATE policies; no PUBLIC/custom/restrictive extras.
select policyname, permissive, roles, cmd, qual, with_check
from pg_catalog.pg_policies
where schemaname = 'public' and tablename = 'user_tracker_documents'
order by policyname;
-- Expected: exactly four policies with the names, roles, commands and
-- request-JWT/user_id predicates enforced by migration 0002 postconditions.
```

The writer's permitted direct privileges are `USAGE` on `public`,
`SELECT`/`INSERT`/`UPDATE` on `public.user_tracker_documents`, and ownership of
the save function. It must not require privileges on the managed `auth`
schema, `auth.uid()`, sequences, unrelated functions, or default ACLs. The
final membership may include the narrowly documented PostgreSQL 16+ platform
creator row described above; no application role can set or inherit writer
privileges. Review `pg_policies` to confirm writer SELECT/INSERT/UPDATE
predicates use the request JWT subject and bind it to `user_id`; there must be
no writer DELETE policy. The authenticated read policy may continue using
`auth.uid()` because the API role has its managed auth access.

Record the Supabase version, migration result, role/JWT used for each check, and
observed HTTP/SQLSTATE outcomes. Do not treat the source assertions or mocked
tests as a substitute for these database checks.
