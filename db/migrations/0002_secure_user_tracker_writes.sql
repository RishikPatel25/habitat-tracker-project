-- Keep tracker reads available to signed-in users, but require all writes to
-- pass through the revision-checked RPC. This is a forward migration; do not
-- edit 0001 because it may already be installed in existing Supabase projects.
begin;

-- Forward migration 0002 is intentionally one-shot. Refuse reruns and partial
-- prior attempts before changing any catalog state; the enclosing transaction
-- rolls back all later changes on every failure.
do $migration_0002_preflight$
declare
  save_oid oid;
  owner_oid oid;
  details text;
begin
  select procedure.oid, procedure.proowner into save_oid, owner_oid
    from pg_catalog.pg_proc procedure
    join pg_catalog.pg_namespace schema on schema.oid = procedure.pronamespace
   where schema.nspname = 'public'
     and procedure.proname = 'save_my_tracker_document'
     and procedure.proargtypes = '3802 20'::pg_catalog.oidvector;
  if save_oid is null then
    raise exception 'Migration 0002 preflight failed: migration 0001 save_my_tracker_document(jsonb,bigint) is missing.';
  end if;
  if exists (select 1 from pg_catalog.pg_roles where oid = owner_oid and rolname = 'ritual_habit_tracker_writer') then
    raise exception 'Migration 0002 has already been applied: the dedicated writer already owns the save RPC.';
  end if;
  if (select procedure.prosecdef from pg_catalog.pg_proc procedure where procedure.oid = save_oid) then
    raise exception 'Migration 0002 preflight failed: the save RPC is already SECURITY DEFINER but is not owned by the writer; this is an unexpected partial or manually modified migration state.';
  end if;

  -- Migration 0001 is the only supported starting policy state. Reject any
  -- extra/restrictive/custom policy rather than letting it compose with or
  -- weaken the user isolation policy during replacement.
  select pg_catalog.string_agg(policy.policyname, ', ' order by policy.policyname)
    into details
    from pg_catalog.pg_policies policy
   where policy.schemaname = 'public' and policy.tablename = 'user_tracker_documents'
     and policy.policyname not in (
       'Users can read their own tracker', 'Users can create their own tracker',
       'Users can update their own tracker', 'Users can delete their own tracker'
     );
  if details is not null then
    raise exception 'Migration 0002 preflight failed: unexpected tracker RLS policies exist: %. Review the policy state before running this one-time migration.', details;
  end if;
  if (select count(*) from pg_catalog.pg_policies
       where schemaname = 'public' and tablename = 'user_tracker_documents') <> 4
     or exists (
       select 1 from pg_catalog.pg_policies policy
        where policy.schemaname = 'public' and policy.tablename = 'user_tracker_documents'
          and ((policy.policyname = 'Users can read their own tracker'
                and (policy.cmd <> 'SELECT' or policy.roles <> array['authenticated']::name[] or policy.permissive <> 'PERMISSIVE'))
            or (policy.policyname = 'Users can create their own tracker'
                and (policy.cmd <> 'INSERT' or policy.roles <> array['authenticated']::name[] or policy.permissive <> 'PERMISSIVE'))
            or (policy.policyname = 'Users can update their own tracker'
                and (policy.cmd <> 'UPDATE' or policy.roles <> array['authenticated']::name[] or policy.permissive <> 'PERMISSIVE'))
            or (policy.policyname = 'Users can delete their own tracker'
                and (policy.cmd <> 'DELETE' or policy.roles <> array['authenticated']::name[] or policy.permissive <> 'PERMISSIVE')))
     ) then
    raise exception 'Migration 0002 preflight failed: tracker RLS policies do not match the exact migration 0001 baseline.';
  end if;

  -- Fail closed on any pre-existing non-owner save-function ACL entry. The
  -- expected baseline is owner EXECUTE plus authenticated EXECUTE only.
  select pg_catalog.string_agg(pg_catalog.format('grantee=%s privilege=%s', acl.grantee, acl.privilege_type), ', ')
    into details
    from pg_catalog.pg_proc procedure
    cross join lateral pg_catalog.aclexplode(coalesce(
      procedure.proacl, pg_catalog.acldefault('f'::pg_catalog."char", procedure.proowner))) acl
   where procedure.oid = save_oid
     and acl.grantee not in (owner_oid, (select oid from pg_catalog.pg_roles where rolname = 'authenticated'));
  if details is not null then
    raise exception 'Migration 0002 preflight failed: unexpected save RPC ACL entries exist: %. Review before retrying.', details;
  end if;
end
$migration_0002_preflight$;

alter table public.user_tracker_documents enable row level security;
alter table public.user_tracker_documents force row level security;

revoke all on table public.user_tracker_documents from public, anon, authenticated;
grant select on table public.user_tracker_documents to authenticated;

-- Also fail if a separate inherited role grant still gives either API role
-- effective table-write privileges. Do not revoke grants from unrelated roles.
do $api_write_check$
declare
  role_name text;
  privilege_name text;
  unexpected text;
begin
  foreach role_name in array array['anon', 'authenticated'] loop
    foreach privilege_name in array array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] loop
      if pg_catalog.has_table_privilege(role_name, 'public.user_tracker_documents', privilege_name) then
        unexpected := concat_ws(', ', unexpected, role_name || ':' || privilege_name);
      end if;
    end loop;
    if pg_catalog.has_any_column_privilege(role_name, 'public.user_tracker_documents', 'INSERT')
       or pg_catalog.has_any_column_privilege(role_name, 'public.user_tracker_documents', 'UPDATE')
       or pg_catalog.has_any_column_privilege(role_name, 'public.user_tracker_documents', 'REFERENCES') then
      unexpected := concat_ws(', ', unexpected, role_name || ':column-level write/reference privilege');
    end if;
  end loop;
  if pg_catalog.has_any_column_privilege('anon', 'public.user_tracker_documents', 'SELECT') then
    unexpected := concat_ws(', ', unexpected, 'anon:column-level SELECT');
  end if;
  if pg_catalog.has_table_privilege('anon', 'public.user_tracker_documents', 'SELECT') then
    unexpected := concat_ws(', ', unexpected, 'anon:SELECT');
  end if;
  if not pg_catalog.has_table_privilege('authenticated', 'public.user_tracker_documents', 'SELECT') then
    unexpected := concat_ws(', ', unexpected, 'authenticated:missing SELECT');
  end if;
  if unexpected is not null then
    raise exception 'Unexpected effective tracker table privileges after migration grants (inherited privileges included): %.', unexpected;
  end if;
end
$api_write_check$;

-- This non-login role is the function owner. On PostgreSQL 16+, creating a
-- role from a CREATEROLE session can add a platform-managed membership back to
-- postgres (ADMIN may be true, but SET and INHERIT are false). That narrowly
-- scoped creator membership is handled by the preflight below.
do $role$
begin
  if not exists (
    select 1 from pg_catalog.pg_roles where rolname = 'ritual_habit_tracker_writer'
  ) then
    -- SUPERUSER, REPLICATION, and BYPASSRLS are false by PostgreSQL default.
    -- Do not request or later alter these privileged attributes: Supabase's
    -- Dashboard postgres role is not a true PostgreSQL superuser.
    execute 'create role ritual_habit_tracker_writer nologin noinherit nocreatedb nocreaterole';
  end if;
end
$role$;

-- NOLOGIN is not an isolation boundary: memberships can still allow SET ROLE,
-- and a pre-existing role may own objects or retain unrelated ACLs. Reject
-- unsafe state transactionally so an operator can review it explicitly.
do $writer_preflight$
declare
  writer_oid oid;
  tracker_oid oid;
  save_oid oid;
  details text;
begin
  select oid into writer_oid from pg_catalog.pg_roles where rolname = 'ritual_habit_tracker_writer';
  if exists (
    select 1 from pg_catalog.pg_roles role
     where role.oid = writer_oid
       and (role.rolsuper or role.rolreplication or role.rolbypassrls)
  ) then
    raise exception 'Migration 0002 cannot use the existing ritual_habit_tracker_writer role: it has SUPERUSER, REPLICATION, or BYPASSRLS enabled. Supabase postgres cannot safely clear these privileged attributes; review or recreate this custom role through an authorized database administrator before retrying.';
  end if;
  select relation.oid into tracker_oid
    from pg_catalog.pg_class relation join pg_catalog.pg_namespace schema on schema.oid = relation.relnamespace
   where schema.nspname = 'public' and relation.relname = 'user_tracker_documents';
  select procedure.oid into save_oid
    from pg_catalog.pg_proc procedure join pg_catalog.pg_namespace schema on schema.oid = procedure.pronamespace
   where schema.nspname = 'public' and procedure.proname = 'save_my_tracker_document'
     and procedure.proargtypes = '3802 20'::pg_catalog.oidvector;
  -- Reject every membership except a non-assumable creator/admin membership
  -- from this database's trusted postgres role or Supabase's platform admin.
  -- PostgreSQL 16+ exposes per-membership SET/INHERIT options. Older versions
  -- have no platform-created creator membership to allow, so reject all rows.
  if pg_catalog.current_setting('server_version_num')::integer >= 160000 then
    execute $membership_check$
      select pg_catalog.string_agg(
               pg_catalog.format('%I is member of %I (grantor %I; admin=%s, inherit=%s, set=%s)',
                 member.rolname, granted.rolname, grantor.rolname,
                 membership.admin_option, membership.inherit_option, membership.set_option), ', ')
        from pg_catalog.pg_auth_members membership
        join pg_catalog.pg_roles granted on granted.oid = membership.roleid
        join pg_catalog.pg_roles member on member.oid = membership.member
        join pg_catalog.pg_roles grantor on grantor.oid = membership.grantor
       where (membership.roleid = $1 or membership.member = $1)
         and not (
           membership.roleid = $1
           and member.rolname = 'postgres'
           and grantor.rolname in ('postgres', 'supabase_admin')
           and membership.inherit_option = false
           and membership.set_option = false
         )
    $membership_check$ into details using writer_oid;
  else
    select pg_catalog.string_agg(
             pg_catalog.format('%I is a member of %I (grantor %I)', member.rolname, granted.rolname, grantor.rolname), ', ')
      into details
      from pg_catalog.pg_auth_members membership
      join pg_catalog.pg_roles granted on granted.oid = membership.roleid
      join pg_catalog.pg_roles member on member.oid = membership.member
      join pg_catalog.pg_roles grantor on grantor.oid = membership.grantor
     where membership.roleid = writer_oid or membership.member = writer_oid;
  end if;
  if details is not null then
    raise exception 'Unsafe role memberships involving ritual_habit_tracker_writer: %. Only a postgres/supabase_admin membership with SET and INHERIT disabled is allowed; review before retrying migration 0002.', details;
  end if;

  select pg_catalog.string_agg(schema.nspname, ', ')
    into details
    from pg_catalog.pg_namespace schema
   where pg_catalog.has_schema_privilege(writer_oid, schema.oid, 'CREATE');
  if details is not null then
    raise exception 'ritual_habit_tracker_writer has effective CREATE privilege through a direct or PUBLIC grant on schemas: %. Review the grant before retrying migration 0002.', details;
  end if;

  select pg_catalog.string_agg(pg_catalog.pg_describe_object(dep.classid, dep.objid, dep.objsubid), ', ')
    into details
    from pg_catalog.pg_shdepend dep
   where dep.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
     and dep.refobjid = writer_oid and dep.deptype = 'o'
     and not (dep.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
              and dep.objid = coalesce(save_oid, 0::oid));
  if details is not null then
    raise exception 'Writer role owns unexpected objects: %. Transfer/review ownership before retrying migration 0002.', details;
  end if;

  select pg_catalog.string_agg(item, ', ') into details from (
    select schema.nspname || ':' || acl.privilege_type as item
      from pg_catalog.pg_namespace schema
      cross join lateral pg_catalog.aclexplode(coalesce(schema.nspacl, pg_catalog.acldefault('n'::pg_catalog."char", schema.nspowner))) acl
     where acl.grantee = writer_oid
       and not (schema.nspname = 'public' and acl.privilege_type = 'USAGE')
    union all
    select schema.nspname || '.' || relation.relname || ':' || acl.privilege_type
      from pg_catalog.pg_class relation
      join pg_catalog.pg_namespace schema on schema.oid = relation.relnamespace
      cross join lateral pg_catalog.aclexplode(coalesce(relation.relacl, pg_catalog.acldefault(
        case when relation.relkind = 'S' then 'S'::pg_catalog."char" else 'r'::pg_catalog."char" end, relation.relowner))) acl
     where acl.grantee = writer_oid
       and not (relation.oid = tracker_oid and acl.privilege_type in ('SELECT', 'INSERT', 'UPDATE'))
    union all
    select schema.nspname || '.' || relation.relname || ':effective sequence access'
      from pg_catalog.pg_class relation
      join pg_catalog.pg_namespace schema on schema.oid = relation.relnamespace
     where relation.relkind = 'S'
       and (pg_catalog.has_sequence_privilege(writer_oid, relation.oid, 'USAGE')
         or pg_catalog.has_sequence_privilege(writer_oid, relation.oid, 'SELECT')
         or pg_catalog.has_sequence_privilege(writer_oid, relation.oid, 'UPDATE'))
    union all
    select schema.nspname || '.' || procedure.proname || ':' || acl.privilege_type
      from pg_catalog.pg_proc procedure
      join pg_catalog.pg_namespace schema on schema.oid = procedure.pronamespace
      cross join lateral pg_catalog.aclexplode(coalesce(procedure.proacl, pg_catalog.acldefault('f'::pg_catalog."char", procedure.proowner))) acl
     where acl.grantee = writer_oid and procedure.oid <> coalesce(save_oid, 0::oid)
    union all
    select coalesce(schema.nspname, '*') || ':' || defaults.defaclobjtype::text || ':' || acl.privilege_type
      from pg_catalog.pg_default_acl defaults
      left join pg_catalog.pg_namespace schema on schema.oid = defaults.defaclnamespace
      cross join lateral pg_catalog.aclexplode(defaults.defaclacl) acl
     where defaults.defaclrole = writer_oid or acl.grantee = writer_oid
  ) privileges;
  if details is not null then
    raise exception 'Writer role has unexpected schema, table, sequence, function, or default privileges: %. Review/remove only these grants before retrying migration 0002.', details;
  end if;
end
$writer_preflight$;

-- Untrusted API roles must not reach postgres or any trusted role that could
-- grant/assume writer. Supabase's authenticator is the trusted PostgREST pool
-- role and is a member of anon, authenticated, and service_role. Exempt only
-- its standard path to service_role from this broad trusted-target test;
-- writer-specific and ADMIN-path checks below still include authenticator.
do $trusted_role_escalation_preflight$
begin
  if pg_catalog.current_setting('server_version_num')::integer >= 160000 then
    if exists (
      select 1 from pg_catalog.pg_roles trusted
       where (trusted.rolsuper or trusted.rolcreaterole or trusted.rolbypassrls
           or trusted.rolname in ('postgres', 'supabase_admin')
           or exists (select 1 from pg_catalog.pg_auth_members membership
                       where membership.roleid = (select oid from pg_catalog.pg_roles where rolname = 'ritual_habit_tracker_writer')
                         and membership.member = trusted.oid and membership.admin_option))
         and (pg_catalog.pg_has_role('anon', trusted.oid, 'set')
           or pg_catalog.pg_has_role('anon', trusted.oid, 'usage')
           or pg_catalog.pg_has_role('authenticated', trusted.oid, 'set')
           or pg_catalog.pg_has_role('authenticated', trusted.oid, 'usage')
           or (trusted.rolname <> 'service_role'
             and (pg_catalog.pg_has_role('authenticator', trusted.oid, 'set')
               or pg_catalog.pg_has_role('authenticator', trusted.oid, 'usage'))))
    ) or exists (
      select 1 from pg_catalog.pg_auth_members membership
      join pg_catalog.pg_roles trusted on trusted.oid = membership.roleid
       where membership.admin_option
         and (trusted.rolsuper or trusted.rolcreaterole or trusted.rolbypassrls
           or trusted.rolname in ('postgres', 'supabase_admin')
           or membership.roleid = (select oid from pg_catalog.pg_roles where rolname = 'ritual_habit_tracker_writer'))
         and (pg_catalog.pg_has_role('anon', membership.member, 'set')
           or pg_catalog.pg_has_role('authenticated', membership.member, 'set')
           or pg_catalog.pg_has_role('authenticator', membership.member, 'set'))
    ) then
      raise exception 'Migration 0002 rejected an application-role SET, INHERIT, or ADMIN path to a trusted role capable of assuming or granting the tracker writer role. Review memberships before retrying.';
    end if;
  else
    if exists (
      select 1 from pg_catalog.pg_roles trusted
       where (trusted.rolsuper or trusted.rolcreaterole or trusted.rolbypassrls
           or trusted.rolname in ('postgres', 'supabase_admin')
           or exists (select 1 from pg_catalog.pg_auth_members membership
                       where membership.roleid = (select oid from pg_catalog.pg_roles where rolname = 'ritual_habit_tracker_writer')
                         and membership.member = trusted.oid and membership.admin_option))
         and (pg_catalog.pg_has_role('anon', trusted.oid, 'member')
           or pg_catalog.pg_has_role('authenticated', trusted.oid, 'member')
           or (trusted.rolname <> 'service_role'
             and pg_catalog.pg_has_role('authenticator', trusted.oid, 'member')))
    ) or exists (
      select 1 from pg_catalog.pg_auth_members membership
      join pg_catalog.pg_roles trusted on trusted.oid = membership.roleid
       where membership.admin_option
         and (trusted.rolsuper or trusted.rolcreaterole or trusted.rolbypassrls
           or trusted.rolname in ('postgres', 'supabase_admin')
           or membership.roleid = (select oid from pg_catalog.pg_roles where rolname = 'ritual_habit_tracker_writer'))
         and (pg_catalog.pg_has_role('anon', membership.member, 'member')
           or pg_catalog.pg_has_role('authenticated', membership.member, 'member')
           or pg_catalog.pg_has_role('authenticator', membership.member, 'member'))
    ) then
      raise exception 'Migration 0002 rejected an application-role membership path to a trusted role capable of assuming or granting the tracker writer role.';
    end if;
  end if;
end
$trusted_role_escalation_preflight$;

-- Change only attributes that the Supabase CREATEROLE administrator can
-- manage on a non-superuser, non-replication role. Privileged attributes were
-- checked above and are not alterable from the restricted Dashboard role.
alter role ritual_habit_tracker_writer
  with nologin nocreatedb nocreaterole noinherit;
grant usage on schema public to ritual_habit_tracker_writer;
grant select, insert, update on table public.user_tracker_documents to ritual_habit_tracker_writer;

drop policy if exists "Users can create their own tracker" on public.user_tracker_documents;
drop policy if exists "Users can update their own tracker" on public.user_tracker_documents;
drop policy if exists "Users can delete their own tracker" on public.user_tracker_documents;

-- Recreate the read policy with its existing ownership condition. RLS remains
-- enabled and forced; the SECURITY DEFINER write function pins each row
-- operation to the verified request JWT subject.
drop policy if exists "Users can read their own tracker" on public.user_tracker_documents;
create policy "Users can read their own tracker"
  on public.user_tracker_documents for select to authenticated
  using ((select auth.uid()) = user_id);

-- The definer role has its own ownership policies. It is not granted to either
-- API role, and all row policies continue to bind access to the caller's JWT.
drop policy if exists "Tracker RPC writer can read own tracker" on public.user_tracker_documents;
create policy "Tracker RPC writer can read own tracker"
  on public.user_tracker_documents for select to ritual_habit_tracker_writer
  using ((select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub'
  )::pg_catalog.uuid) = user_id);

drop policy if exists "Tracker RPC writer can create own tracker" on public.user_tracker_documents;
create policy "Tracker RPC writer can create own tracker"
  on public.user_tracker_documents for insert to ritual_habit_tracker_writer
  with check ((select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub'
  )::pg_catalog.uuid) = user_id);

drop policy if exists "Tracker RPC writer can update own tracker" on public.user_tracker_documents;
create policy "Tracker RPC writer can update own tracker"
  on public.user_tracker_documents for update to ritual_habit_tracker_writer
  using ((select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub'
  )::pg_catalog.uuid) = user_id)
  with check ((select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub'
  )::pg_catalog.uuid) = user_id);

-- Build expected policy expressions through PostgreSQL's own parser. The
-- postcondition compares pg_get_expr() output for the installed and expected
-- parse trees, rather than accepting policies based on token/regex matches.
-- A temporary relation with the same user_id type/column position makes the
-- deparsed expressions directly comparable across PostgreSQL 15 and 16+.
create temporary table migration_0002_expected_tracker_policy (user_id uuid)
  on commit drop;
create policy migration_0002_expected_authenticated_read
  on pg_temp.migration_0002_expected_tracker_policy for select to authenticated
  using ((select auth.uid()) = user_id);
create policy migration_0002_expected_writer_read
  on pg_temp.migration_0002_expected_tracker_policy for select to ritual_habit_tracker_writer
  using ((select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub'
  )::pg_catalog.uuid) = user_id);
create policy migration_0002_expected_writer_insert
  on pg_temp.migration_0002_expected_tracker_policy for insert to ritual_habit_tracker_writer
  with check ((select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub'
  )::pg_catalog.uuid) = user_id);
create policy migration_0002_expected_writer_update
  on pg_temp.migration_0002_expected_tracker_policy for update to ritual_habit_tracker_writer
  using ((select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub'
  )::pg_catalog.uuid) = user_id)
  with check ((select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
    nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::pg_catalog.jsonb ->> 'sub'
  )::pg_catalog.uuid) = user_id);

create or replace function public.save_my_tracker_document(p_data jsonb, p_expected_revision bigint)
returns setof public.user_tracker_documents
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_user_id_text text;
  v_claims_text text;
  v_claims pg_catalog.jsonb;
  v_revision bigint;
  v_exists boolean;
begin
  -- PostgREST sets these values from the already-verified request JWT. Read
  -- only its subject; never take the row owner from p_data or a caller argument.
  v_user_id_text := nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), '');
  if v_user_id_text is null then
    v_claims_text := nullif(pg_catalog.current_setting('request.jwt.claims', true), '');
    if v_claims_text is not null then
      begin
        v_claims := v_claims_text::pg_catalog.jsonb;
      exception when invalid_text_representation then
        raise exception 'Authenticated request claims are malformed.' using errcode = '22023';
      end;
      v_user_id_text := v_claims ->> 'sub';
    end if;
  end if;

  if v_user_id_text is null or pg_catalog.btrim(v_user_id_text) = '' then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;
  begin
    v_user_id := v_user_id_text::pg_catalog.uuid;
  exception when invalid_text_representation then
    raise exception 'Authenticated user ID claim is invalid.' using errcode = '22023';
  end;

  if p_data is null or pg_catalog.jsonb_typeof(p_data) is distinct from 'object' then
    raise exception 'Tracker data must be a JSON object.' using errcode = '22023';
  end if;

  -- Validate the known snapshot containers without rejecting omitted fields or
  -- future fields. This accepts current snapshots and older partial documents,
  -- while preventing malformed top-level values from poisoning cloud state.
  if exists (
    select 1
      from (values
        ('habits', 'array'),
        ('archivedHabits', 'array'),
        ('goals', 'array'),
        ('notes', 'array'),
        ('checksData', 'object'),
        ('moodData', 'object'),
        ('sleepData', 'object')
      ) as expected(field_name, expected_type)
     where pg_catalog.jsonb_exists(p_data, expected.field_name)
       and pg_catalog.jsonb_typeof(pg_catalog.jsonb_extract_path(p_data, expected.field_name))
           is distinct from expected.expected_type
  ) then
    raise exception 'Tracker data contains an invalid collection.' using errcode = '22023';
  end if;

  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(pg_catalog.jsonb_extract_path(p_data, 'habits')) as item(value)
     where pg_catalog.jsonb_typeof(item.value) is distinct from 'object'
        or pg_catalog.jsonb_typeof(pg_catalog.jsonb_extract_path(item.value, 'id')) is distinct from 'string'
        or pg_catalog.jsonb_extract_path_text(item.value, 'id') !~ '^[A-Za-z0-9_-]{1,128}$'
        or pg_catalog.jsonb_typeof(pg_catalog.jsonb_extract_path(item.value, 'title')) is distinct from 'string'
        or pg_catalog.btrim(pg_catalog.jsonb_extract_path_text(item.value, 'title')) = ''
  ) or exists (
    select 1
      from pg_catalog.jsonb_array_elements(pg_catalog.jsonb_extract_path(p_data, 'archivedHabits')) as item(value)
     where pg_catalog.jsonb_typeof(item.value) is distinct from 'object'
        or pg_catalog.jsonb_typeof(pg_catalog.jsonb_extract_path(item.value, 'id')) is distinct from 'string'
        or pg_catalog.jsonb_extract_path_text(item.value, 'id') !~ '^[A-Za-z0-9_-]{1,128}$'
        or pg_catalog.jsonb_typeof(pg_catalog.jsonb_extract_path(item.value, 'title')) is distinct from 'string'
        or pg_catalog.btrim(pg_catalog.jsonb_extract_path_text(item.value, 'title')) = ''
  ) then
    raise exception 'Habit records require a safe ID and a non-empty title.' using errcode = '22023';
  end if;

  if pg_catalog.jsonb_exists(p_data, 'theme')
     and pg_catalog.jsonb_extract_path_text(p_data, 'theme') is distinct from 'dark'
     and pg_catalog.jsonb_extract_path_text(p_data, 'theme') is distinct from 'light' then
    raise exception 'Tracker theme must be dark or light.' using errcode = '22023';
  end if;

  if pg_catalog.jsonb_exists(p_data, 'themeSettings')
     and pg_catalog.jsonb_typeof(pg_catalog.jsonb_extract_path(p_data, 'themeSettings'))
         not in ('object', 'null') then
    raise exception 'Tracker theme settings must be an object or null.' using errcode = '22023';
  end if;

  if pg_catalog.jsonb_exists(p_data, 'focusMode')
     and pg_catalog.jsonb_typeof(pg_catalog.jsonb_extract_path(p_data, 'focusMode'))
         is distinct from 'boolean' then
    raise exception 'Tracker focus mode must be a boolean.' using errcode = '22023';
  end if;

  if pg_catalog.jsonb_exists(p_data, 'schemaVersion')
     and pg_catalog.jsonb_typeof(pg_catalog.jsonb_extract_path(p_data, 'schemaVersion'))
         is distinct from 'number' then
    raise exception 'Tracker schema version must be numeric.' using errcode = '22023';
  end if;

  select doc.revision into v_revision
    from public.user_tracker_documents as doc
    where doc.user_id = v_user_id
    for update;
  v_exists := found;

  if not v_exists then
    if p_expected_revision is distinct from 0 then
      raise exception 'Tracker revision conflict. Refresh and merge local changes.' using errcode = '40001';
    end if;
    insert into public.user_tracker_documents (user_id, data, revision)
      values (v_user_id, p_data, 1)
      on conflict (user_id) do nothing;
    if not found then
      raise exception 'Tracker revision conflict. Refresh and merge local changes.' using errcode = '40001';
    end if;
  else
    if p_expected_revision is distinct from v_revision then
      raise exception 'Tracker revision conflict. Refresh and merge local changes.' using errcode = '40001';
    end if;
    update public.user_tracker_documents as doc
      set data = p_data, revision = doc.revision + 1
      where doc.user_id = v_user_id;
  end if;

  return query
    select doc.*
      from public.user_tracker_documents as doc
     where doc.user_id = v_user_id;
end;
$$;

-- Set the RPC ACL before ownership transfer: after ownership changes, the
-- restricted Dashboard postgres role may no longer have owner rights to alter
-- this function's ACL. Supabase's postgres role needs temporary SET capability
-- plus CREATE on the function schema to transfer ownership. Keep both grants
-- transactional and temporary. PG16+ supports non-inheriting membership
-- options; older supported versions use the default grant, revoked below.
revoke all on function public.save_my_tracker_document(jsonb, bigint) from public, anon, authenticated;
grant execute on function public.save_my_tracker_document(jsonb, bigint) to authenticated;

do $temporary_membership$
begin
  if pg_catalog.current_setting('server_version_num')::integer >= 160000 then
    execute 'grant ritual_habit_tracker_writer to postgres with admin false, inherit false, set true';
  else
    execute 'grant ritual_habit_tracker_writer to postgres';
  end if;
end
$temporary_membership$;

grant create on schema public to ritual_habit_tracker_writer;
alter function public.save_my_tracker_document(jsonb, bigint) owner to ritual_habit_tracker_writer;
revoke create on schema public from ritual_habit_tracker_writer;
revoke ritual_habit_tracker_writer from postgres;

-- Verify final role memberships by grantor and per-membership options. A
-- PostgreSQL 16+ platform creator membership is allowed only for postgres,
-- only from a trusted grantor, and only with SET/INHERIT disabled. The
-- temporary grant above must no longer allow postgres to SET ROLE.
do $writer_postconditions$
declare
  writer_oid oid;
  function_oid oid;
  details text;
  -- Supabase documents these as platform/database service identities. They
  -- may hold platform-controlled membership paths and are not assignable via
  -- application JWTs. Do not include anon, authenticated, authenticator,
  -- service_role, the dedicated writer, or arbitrary custom roles here.
  platform_admin_roles constant text[] := array[
    'postgres', 'supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin',
    'supabase_realtime_admin', 'supabase_replication_admin', 'supabase_etl_admin',
    'supabase_functions_admin'
  ];
begin
  select oid into writer_oid from pg_catalog.pg_roles where rolname = 'ritual_habit_tracker_writer';
  select procedure.oid into function_oid
    from pg_catalog.pg_proc procedure
    join pg_catalog.pg_namespace schema on schema.oid = procedure.pronamespace
   where schema.nspname = 'public'
     and procedure.proname = 'save_my_tracker_document'
     and procedure.proargtypes = '3802 20'::pg_catalog.oidvector;

  if pg_catalog.current_setting('server_version_num')::integer >= 160000 then
    execute $membership_postcheck$
      select pg_catalog.string_agg(
               pg_catalog.format('%I is member of %I (grantor %I; admin=%s, inherit=%s, set=%s)',
                 member.rolname, granted.rolname, grantor.rolname,
                 membership.admin_option, membership.inherit_option, membership.set_option), ', ')
        from pg_catalog.pg_auth_members membership
        join pg_catalog.pg_roles granted on granted.oid = membership.roleid
        join pg_catalog.pg_roles member on member.oid = membership.member
        join pg_catalog.pg_roles grantor on grantor.oid = membership.grantor
       where (membership.roleid = $1 or membership.member = $1)
         and not (
           membership.roleid = $1
           and member.rolname = 'postgres'
           and grantor.rolname in ('postgres', 'supabase_admin')
           and membership.inherit_option = false
           and membership.set_option = false
         )
    $membership_postcheck$ into details using writer_oid;
    if pg_catalog.pg_has_role('postgres', writer_oid, 'set') then
      raise exception 'Temporary postgres SET membership for ritual_habit_tracker_writer remains after ownership transfer.';
    end if;
    if pg_catalog.pg_has_role('anon', writer_oid, 'set')
       or pg_catalog.pg_has_role('anon', writer_oid, 'usage')
       or pg_catalog.pg_has_role('authenticated', writer_oid, 'set')
       or pg_catalog.pg_has_role('authenticated', writer_oid, 'usage')
       or pg_catalog.pg_has_role('authenticator', writer_oid, 'set')
       or pg_catalog.pg_has_role('authenticator', writer_oid, 'usage')
       or pg_catalog.pg_has_role('service_role', writer_oid, 'set')
       or pg_catalog.pg_has_role('service_role', writer_oid, 'usage') then
      raise exception 'An application role can assume or inherit ritual_habit_tracker_writer.';
    end if;
  else
    select pg_catalog.string_agg(
             pg_catalog.format('%I is a member of %I (grantor %I)', member.rolname, granted.rolname, grantor.rolname), ', ')
      into details
      from pg_catalog.pg_auth_members membership
      join pg_catalog.pg_roles granted on granted.oid = membership.roleid
      join pg_catalog.pg_roles member on member.oid = membership.member
      join pg_catalog.pg_roles grantor on grantor.oid = membership.grantor
     where membership.roleid = writer_oid or membership.member = writer_oid;
  end if;
  if details is not null then
    raise exception 'Unexpected writer role membership remains after ownership transfer: %.', details;
  end if;

  -- Recheck effective paths after the writer membership and owner transfer.
  if pg_catalog.current_setting('server_version_num')::integer >= 160000 then
    if exists (
      select 1 from pg_catalog.pg_roles trusted
       where (trusted.rolsuper or trusted.rolcreaterole or trusted.rolbypassrls
           or trusted.rolname in ('postgres', 'supabase_admin')
           or exists (select 1 from pg_catalog.pg_auth_members membership
                       where membership.roleid = writer_oid
                         and membership.member = trusted.oid and membership.admin_option))
         and (pg_catalog.pg_has_role('anon', trusted.oid, 'set')
           or pg_catalog.pg_has_role('anon', trusted.oid, 'usage')
           or pg_catalog.pg_has_role('authenticated', trusted.oid, 'set')
           or pg_catalog.pg_has_role('authenticated', trusted.oid, 'usage')
           or (trusted.rolname <> 'service_role'
             and (pg_catalog.pg_has_role('authenticator', trusted.oid, 'set')
               or pg_catalog.pg_has_role('authenticator', trusted.oid, 'usage'))))
    ) or exists (
      select 1 from pg_catalog.pg_auth_members membership
      join pg_catalog.pg_roles trusted on trusted.oid = membership.roleid
       where membership.admin_option
         and (trusted.rolsuper or trusted.rolcreaterole or trusted.rolbypassrls
           or trusted.rolname in ('postgres', 'supabase_admin') or membership.roleid = writer_oid)
         and (pg_catalog.pg_has_role('anon', membership.member, 'set')
           or pg_catalog.pg_has_role('authenticated', membership.member, 'set')
           or pg_catalog.pg_has_role('authenticator', membership.member, 'set'))
    ) then
      raise exception 'An application role can reach a trusted role with writer escalation capability after migration 0002.';
    end if;
  elsif exists (
    select 1 from pg_catalog.pg_roles trusted
     where (trusted.rolsuper or trusted.rolcreaterole or trusted.rolbypassrls
         or trusted.rolname in ('postgres', 'supabase_admin')
         or exists (select 1 from pg_catalog.pg_auth_members membership
                     where membership.roleid = writer_oid
                       and membership.member = trusted.oid and membership.admin_option))
       and (pg_catalog.pg_has_role('anon', trusted.oid, 'member')
         or pg_catalog.pg_has_role('authenticated', trusted.oid, 'member')
          or (trusted.rolname <> 'service_role'
            and pg_catalog.pg_has_role('authenticator', trusted.oid, 'member')))
  ) then
    raise exception 'An application role has a membership path to a trusted role with writer escalation capability after migration 0002.';
  end if;

  if pg_catalog.has_schema_privilege(writer_oid, 'public', 'CREATE') then
    raise exception 'Temporary CREATE privilege remains on the public schema for ritual_habit_tracker_writer.';
  end if;
  if exists (
    select 1 from pg_catalog.pg_roles role
     where role.rolname = 'ritual_habit_tracker_writer'
       and (role.rolcanlogin or role.rolsuper or role.rolcreatedb or role.rolcreaterole
         or role.rolinherit or role.rolreplication or role.rolbypassrls)
  ) then
    raise exception 'Writer role attributes are not in the required least-privilege state.';
  end if;
  if (select procedure.proowner from pg_catalog.pg_proc procedure where procedure.oid = function_oid)
       is distinct from writer_oid
     or not (select procedure.prosecdef from pg_catalog.pg_proc procedure where procedure.oid = function_oid)
     or not exists (
       select 1 from pg_catalog.pg_proc procedure
        where procedure.oid = function_oid and 'search_path=""' = any(procedure.proconfig)
     ) then
    raise exception 'Save RPC ownership or SECURITY DEFINER configuration did not reach the expected state.';
  end if;
  select pg_catalog.string_agg(
           pg_catalog.format('grantee=%s grantor=%s privilege=%s grantable=%s',
             coalesce(role.rolname, 'PUBLIC'), coalesce(grantor.rolname, '<missing>'),
             acl.privilege_type, acl.is_grantable), ', ')
    into details
    from pg_catalog.pg_proc procedure
    cross join lateral pg_catalog.aclexplode(coalesce(
      procedure.proacl, pg_catalog.acldefault('f'::pg_catalog."char", procedure.proowner))) acl
    left join pg_catalog.pg_roles role on role.oid = acl.grantee
    left join pg_catalog.pg_roles grantor on grantor.oid = acl.grantor
   where procedure.oid = function_oid
     and (acl.grantee not in (writer_oid, (select oid from pg_catalog.pg_roles where rolname = 'authenticated'))
       or acl.grantor <> writer_oid
       or acl.privilege_type <> 'EXECUTE'
       or acl.is_grantable);
  if details is not null then
    raise exception 'Save RPC has unexpected direct ACL entries: %.', details;
  end if;
  if (select count(*) from pg_catalog.pg_proc procedure
       cross join lateral pg_catalog.aclexplode(coalesce(
         procedure.proacl, pg_catalog.acldefault('f'::pg_catalog."char", procedure.proowner))) acl
      where procedure.oid = function_oid) <> 2
     or not exists (
       select 1 from pg_catalog.pg_proc procedure
       cross join lateral pg_catalog.aclexplode(coalesce(
         procedure.proacl, pg_catalog.acldefault('f'::pg_catalog."char", procedure.proowner))) acl
       where procedure.oid = function_oid and acl.grantee = writer_oid
         and acl.grantor = writer_oid and acl.privilege_type = 'EXECUTE' and not acl.is_grantable
     )
     or not exists (
       select 1 from pg_catalog.pg_proc procedure
       cross join lateral pg_catalog.aclexplode(coalesce(
         procedure.proacl, pg_catalog.acldefault('f'::pg_catalog."char", procedure.proowner))) acl
       where procedure.oid = function_oid
         and acl.grantee = (select oid from pg_catalog.pg_roles where rolname = 'authenticated')
         and acl.grantor = writer_oid and acl.privilege_type = 'EXECUTE' and not acl.is_grantable
     ) then
    raise exception 'Save RPC ACL must contain exactly owner and authenticated EXECUTE entries, granted by the owner without grant option.';
  end if;
  if pg_catalog.current_setting('server_version_num')::integer >= 160000 then
    select pg_catalog.string_agg(role.rolname, ', ' order by role.rolname)
      into details
      from pg_catalog.pg_roles role
     where not role.rolsuper
       and role.oid not in (writer_oid, (select oid from pg_catalog.pg_roles where rolname = 'authenticated'),
         (select oid from pg_catalog.pg_roles where rolname = 'authenticator'))
       and role.rolname::text <> all (platform_admin_roles)
       and (pg_catalog.pg_has_role(role.oid, (select oid from pg_catalog.pg_roles where rolname = 'authenticated'), 'set')
         or pg_catalog.pg_has_role(role.oid, (select oid from pg_catalog.pg_roles where rolname = 'authenticated'), 'usage')
         or exists (
           select 1 from pg_catalog.pg_auth_members membership
            where membership.roleid = (select oid from pg_catalog.pg_roles where rolname = 'authenticated')
              and membership.admin_option
              and pg_catalog.pg_has_role(role.oid, membership.member, 'set')
         ));
    if details is not null then
      raise exception 'Unexpected role membership can obtain authenticated tracker RPC privileges: %.', details;
    end if;
  else
    select pg_catalog.string_agg(role.rolname, ', ' order by role.rolname)
      into details
      from pg_catalog.pg_roles role
     where not role.rolsuper
       and role.oid not in (writer_oid, (select oid from pg_catalog.pg_roles where rolname = 'authenticated'),
         (select oid from pg_catalog.pg_roles where rolname = 'authenticator'))
       and role.rolname::text <> all (platform_admin_roles)
       and (pg_catalog.pg_has_role(role.oid, (select oid from pg_catalog.pg_roles where rolname = 'authenticated'), 'member')
         or exists (
           select 1 from pg_catalog.pg_auth_members membership
            where membership.roleid = (select oid from pg_catalog.pg_roles where rolname = 'authenticated')
              and membership.admin_option
              and pg_catalog.pg_has_role(role.oid, membership.member, 'member')
         ));
    if details is not null then
      raise exception 'Unexpected role membership can obtain authenticated tracker RPC privileges: %.', details;
    end if;
  end if;

  -- Effective EXECUTE is a separate question from direct ACLs and role
  -- membership. PostgreSQL superusers inherently execute functions, and
  -- these named Supabase service/admin roles can have platform-controlled
  -- effective access. Keep them out of this application-role check without
  -- excluding them from the membership checks above.
  select pg_catalog.string_agg(role.rolname, ', ' order by role.rolname)
    into details
    from pg_catalog.pg_roles role
   where not role.rolsuper
     and role.oid not in (writer_oid, (select oid from pg_catalog.pg_roles where rolname = 'authenticated'),
       (select oid from pg_catalog.pg_roles where rolname = 'authenticator'))
     and role.rolname::text <> all (platform_admin_roles)
     and pg_catalog.has_function_privilege(role.oid, function_oid, 'EXECUTE');
  if pg_catalog.has_function_privilege('anon', function_oid, 'EXECUTE') then
    details := concat_ws(', ', details, 'anon has effective EXECUTE');
  end if;
  if not pg_catalog.has_function_privilege('authenticated', function_oid, 'EXECUTE') then
    details := concat_ws(', ', details, 'authenticated is missing effective EXECUTE');
  end if;
  if pg_catalog.has_function_privilege('authenticator', function_oid, 'EXECUTE') then
    if pg_catalog.current_setting('server_version_num')::integer >= 160000 then
      if not (pg_catalog.pg_has_role('authenticator', 'authenticated', 'set')
           or pg_catalog.pg_has_role('authenticator', 'authenticated', 'usage')) then
        details := concat_ws(', ', details, 'authenticator has EXECUTE without the intended authenticated role path');
      end if;
    elsif not pg_catalog.pg_has_role('authenticator', 'authenticated', 'member') then
      details := concat_ws(', ', details, 'authenticator has EXECUTE without the intended authenticated role path');
    end if;
  end if;
  if details is not null then
    raise exception 'Save RPC effective EXECUTE permissions are available to unexpected application roles: %.', details;
  end if;

  -- The intended policy set is exactly one authenticated read policy and
  -- writer read/insert/update policies. Any extra permissive or restrictive
  -- policy could change the effective isolation boundary.
  select pg_catalog.string_agg(policy.policyname, ', ' order by policy.policyname)
    into details
    from pg_catalog.pg_policies policy
   where policy.schemaname = 'public' and policy.tablename = 'user_tracker_documents'
     and policy.policyname not in (
       'Users can read their own tracker', 'Tracker RPC writer can read own tracker',
       'Tracker RPC writer can create own tracker', 'Tracker RPC writer can update own tracker'
     );
  if details is not null
     or (select count(*) from pg_catalog.pg_policies
          where schemaname = 'public' and tablename = 'user_tracker_documents') <> 4
     or exists (
       select 1 from pg_catalog.pg_policies policy
        where policy.schemaname = 'public' and policy.tablename = 'user_tracker_documents'
          and ((policy.policyname = 'Users can read their own tracker'
                and (policy.permissive <> 'PERMISSIVE' or policy.cmd <> 'SELECT'
                   or policy.roles <> array['authenticated']::name[]))
            or (policy.policyname = 'Tracker RPC writer can read own tracker'
                and (policy.permissive <> 'PERMISSIVE' or policy.cmd <> 'SELECT'
                  or policy.roles <> array['ritual_habit_tracker_writer']::name[]))
            or (policy.policyname = 'Tracker RPC writer can create own tracker'
                and (policy.permissive <> 'PERMISSIVE' or policy.cmd <> 'INSERT'
                  or policy.roles <> array['ritual_habit_tracker_writer']::name[]))
            or (policy.policyname = 'Tracker RPC writer can update own tracker'
                and (policy.permissive <> 'PERMISSIVE' or policy.cmd <> 'UPDATE'
                  or policy.roles <> array['ritual_habit_tracker_writer']::name[])))
     ) then
    raise exception 'Tracker RLS policies do not match the exact authenticated-read and writer-only JWT-scoped policy set: %.', coalesce(details, 'policy role/command/predicate mismatch');
  end if;

  -- Compare canonical deparses of the stored PostgreSQL expression trees with
  -- trees parsed from the exact intended predicates above. Equality rejects
  -- CASE/OR/constant predicates and any other expression that is not the
  -- expected subject-to-user_id comparison.
  if exists (
    select 1
      from (values
        ('Users can read their own tracker'::text, 'migration_0002_expected_authenticated_read'::text, 'qual'::text),
        ('Tracker RPC writer can read own tracker', 'migration_0002_expected_writer_read', 'qual'),
        ('Tracker RPC writer can create own tracker', 'migration_0002_expected_writer_insert', 'with_check'),
        ('Tracker RPC writer can update own tracker', 'migration_0002_expected_writer_update', 'qual'),
        ('Tracker RPC writer can update own tracker', 'migration_0002_expected_writer_update', 'with_check')
      ) expected(policy_name, expected_name, expression_kind)
      join pg_catalog.pg_policies actual
        on actual.schemaname = 'public'
       and actual.tablename = 'user_tracker_documents'
       and actual.policyname = expected.policy_name
      join pg_catalog.pg_policy actual_tree
        on actual_tree.polrelid = 'public.user_tracker_documents'::pg_catalog.regclass
       and actual_tree.polname = actual.policyname
      join pg_catalog.pg_policy expected_tree
        on expected_tree.polrelid = 'pg_temp.migration_0002_expected_tracker_policy'::pg_catalog.regclass
       and expected_tree.polname = expected.expected_name
      where case expected.expression_kind
        when 'qual' then pg_catalog.pg_get_expr(actual_tree.polqual, actual_tree.polrelid)
          is distinct from pg_catalog.pg_get_expr(expected_tree.polqual, expected_tree.polrelid)
        when 'with_check' then pg_catalog.pg_get_expr(actual_tree.polwithcheck, actual_tree.polrelid)
          is distinct from pg_catalog.pg_get_expr(expected_tree.polwithcheck, expected_tree.polrelid)
        else true
      end
  ) then
    raise exception 'Tracker RLS policy expression trees do not match the canonical user-scoped predicates.';
  end if;
end
$writer_postconditions$;

notify pgrst, 'reload schema';

commit;
