-- Keep tracker reads available to signed-in users, but require all writes to
-- pass through the revision-checked RPC. This is a forward migration; do not
-- edit 0001 because it may already be installed in existing Supabase projects.
begin;

revoke all on table public.user_tracker_documents from public, anon, authenticated;
grant select on table public.user_tracker_documents to authenticated;

-- This non-login role is the function owner. It has no BYPASSRLS capability
-- and receives only the privileges needed by the save function.
do $role$
begin
  if not exists (
    select 1 from pg_catalog.pg_roles where rolname = 'ritual_habit_tracker_writer'
  ) then
    execute 'create role ritual_habit_tracker_writer nologin';
  end if;
end
$role$;
alter role ritual_habit_tracker_writer
  with nologin nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls;
grant usage on schema public, auth to ritual_habit_tracker_writer;
grant execute on function auth.uid() to ritual_habit_tracker_writer;
grant select, insert, update on table public.user_tracker_documents to ritual_habit_tracker_writer;

drop policy if exists "Users can create their own tracker" on public.user_tracker_documents;
drop policy if exists "Users can update their own tracker" on public.user_tracker_documents;
drop policy if exists "Users can delete their own tracker" on public.user_tracker_documents;

-- Recreate the read policy with its existing ownership condition. RLS remains
-- enabled and forced; the SECURITY DEFINER write function independently pins
-- every row operation to auth.uid().
drop policy if exists "Users can read their own tracker" on public.user_tracker_documents;
create policy "Users can read their own tracker"
  on public.user_tracker_documents for select to authenticated
  using ((select auth.uid()) = user_id);

-- The definer role has its own ownership policies. It is not granted to either
-- API role, and all row policies continue to bind access to the caller's JWT.
drop policy if exists "Tracker RPC writer can read own tracker" on public.user_tracker_documents;
create policy "Tracker RPC writer can read own tracker"
  on public.user_tracker_documents for select to ritual_habit_tracker_writer
  using ((select auth.uid()) = user_id);

drop policy if exists "Tracker RPC writer can create own tracker" on public.user_tracker_documents;
create policy "Tracker RPC writer can create own tracker"
  on public.user_tracker_documents for insert to ritual_habit_tracker_writer
  with check ((select auth.uid()) = user_id);

drop policy if exists "Tracker RPC writer can update own tracker" on public.user_tracker_documents;
create policy "Tracker RPC writer can update own tracker"
  on public.user_tracker_documents for update to ritual_habit_tracker_writer
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create or replace function public.save_my_tracker_document(p_data jsonb, p_expected_revision bigint)
returns setof public.user_tracker_documents
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_revision bigint;
  v_exists boolean;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    raise exception 'Authentication is required.' using errcode = '42501';
  end if;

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

-- Keep the definer limited to the role with scoped table grants and RLS above.
-- PostgreSQL requires CREATE on the containing schema when changing function
-- ownership; grant it only for this transactional ownership change, then drop it.
grant create on schema public to ritual_habit_tracker_writer;
alter function public.save_my_tracker_document(jsonb, bigint) owner to ritual_habit_tracker_writer;
revoke create on schema public from ritual_habit_tracker_writer;

revoke all on function public.save_my_tracker_document(jsonb, bigint) from public, anon, authenticated;
grant execute on function public.save_my_tracker_document(jsonb, bigint) to authenticated;

notify pgrst, 'reload schema';

commit;
