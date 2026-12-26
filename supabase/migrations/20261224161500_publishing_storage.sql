-- supabase/migrations/20261224161500_publishing_storage.sql
-- Open publishing metadata (license, language, published_at, takedown rollup),
-- global content-addressed object_blobs, lfs_objects.verified hardening,
-- upload intents, and published_artifacts.

create type public.project_license as enum ('cc-by-4.0', 'cc0-1.0');
create type public.artifact_kind as enum ('manuscript', 'dataset', 'supplement');
create type public.takedown_state as enum ('live', 'under_review', 'taken_down', 'restored');

alter table public.projects
  add column license public.project_license,
  add column language_code text not null default 'en',
  add column published_at timestamptz,
  add column all_artifacts_taken_down boolean not null default false;

alter table public.projects
  add constraint projects_language_code_format check (language_code ~ '^[a-z]{2}$');

-- Backfill already-listed rows before adding the listed-license check.
alter table public.projects disable trigger projects_guard_update;

update public.projects as projects
   set published_at = coalesce(projects.published_at, projects.created_at),
       license = coalesce(projects.license, 'cc-by-4.0'::public.project_license)
 where projects.status <> 'draft';

alter table public.projects enable trigger projects_guard_update;

alter table public.projects
  add constraint projects_listed_requires_license check (
    status in ('draft', 'halted') or license is not null
  );

create index projects_listed_language_idx
  on public.projects (language_code)
  where status in ('active', 'paused', 'open_foundation', 'completed')
    and not all_artifacts_taken_down;

create or replace function public.set_project_defaults()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  -- The owner always comes from the session, never from the request body.
  new.owner_id := auth.uid();
  new.repo_slug := public.unique_repo_slug(new.title);
  new.status := 'draft';
  new.escrow_balance_usdc := 0;
  new.escrow_contract_address := null;
  new.successor_project_id := null;
  new.published_at := null;
  new.all_artifacts_taken_down := false;
  new.language_code := coalesce(nullif(lower(btrim(new.language_code)), ''), 'en');
  if new.last_verified_at is null then
    new.last_verified_at := now();
  end if;
  return new;
end;
$$;

revoke all on function public.set_project_defaults() from public, anon, authenticated;

create or replace function public.guard_project_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
  moderation_flag boolean;
  takedown_flag boolean;
begin
  if invoker is null or invoker in ('', 'none') then
    invoker := session_user;
  end if;

  -- A forged JWT role claim under the authenticated database role must not pass.
  privileged :=
    (
      invoker in ('postgres', 'supabase_admin', 'service_role')
      or exists (
        select 1
          from pg_catalog.pg_roles
         where rolname = invoker
           and (rolsuper or rolbypassrls)
      )
    )
    and coalesce(auth.role(), '') = 'service_role';

  moderation_flag := coalesce(current_setting('stoa.allow_moderation_project_status', true), 'off') = 'on';
  takedown_flag := coalesce(current_setting('stoa.allow_artifact_takedown_sync', true), 'off') = 'on';

  if new.owner_id is distinct from old.owner_id then
    raise exception 'owner cannot be reassigned';
  end if;
  if new.repo_slug is distinct from old.repo_slug then
    raise exception 'project key cannot be changed';
  end if;

  new.language_code := coalesce(nullif(lower(btrim(new.language_code)), ''), old.language_code);

  if not privileged then
    new.escrow_balance_usdc := old.escrow_balance_usdc;
    new.escrow_contract_address := old.escrow_contract_address;
    new.successor_project_id := old.successor_project_id;
    new.published_at := old.published_at;

    if not takedown_flag then
      new.all_artifacts_taken_down := old.all_artifacts_taken_down;
    end if;

    if not moderation_flag
       and (
         new.status in ('halted', 'open_foundation')
         or old.status in ('halted', 'open_foundation')
       )
       and new.status is distinct from old.status then
      raise exception 'that status is set by Stoa, not by the project lead';
    end if;

    if old.published_at is not null then
      if new.license is distinct from old.license then
        raise exception 'license cannot be changed after publishing';
      end if;
      if new.language_code is distinct from old.language_code then
        raise exception 'language cannot be changed after publishing';
      end if;
    end if;
  end if;

  if old.status = 'draft'
     and new.status in ('active', 'paused', 'open_foundation', 'completed') then
    if new.license is null then
      raise exception 'a license is required before publishing';
    end if;
    new.published_at := coalesce(old.published_at, now());
  end if;

  return new;
end;
$$;

revoke all on function public.guard_project_update() from public, anon, authenticated;

grant select (license, language_code, published_at, all_artifacts_taken_down)
  on public.projects to anon, authenticated;
grant insert (license, language_code) on public.projects to authenticated;
grant update (license, language_code) on public.projects to authenticated;

-- Global content-addressed blob registry (service_role only).
-- Keys stay provider-agnostic (blobs/sha256/aa/bb/<oid>) with storage_profile
-- supporting future Backblaze B2 migration or tiered cold storage.
create table public.object_blobs (
  oid text primary key,
  size_bytes bigint not null,
  storage_profile text not null default 'default',
  storage_key text not null unique,
  verified boolean not null default false,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  constraint object_blobs_oid_hex check (oid ~ '^[0-9a-f]{64}$'),
  constraint object_blobs_size_nonnegative check (size_bytes >= 0),
  constraint object_blobs_profile_not_empty check (btrim(storage_profile) <> ''),
  constraint object_blobs_key_format check (
    storage_key = 'blobs/sha256/' || substr(oid, 1, 2) || '/' || substr(oid, 3, 2) || '/' || oid
  )
);

alter table public.object_blobs enable row level security;
alter table public.object_blobs force row level security;

revoke all on public.object_blobs from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.object_blobs to service_role;

-- Harden lfs_objects: authenticated leads can record local pointer claims,
-- but only service_role (upload-finalize) can mark verified = true.
revoke insert on public.lfs_objects from authenticated;
grant insert (oid, project_id, size_bytes) on public.lfs_objects to authenticated;

create or replace function public.guard_lfs_object_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
begin
  if invoker is null or invoker in ('', 'none') then
    invoker := session_user;
  end if;

  privileged :=
    (
      invoker in ('postgres', 'supabase_admin', 'service_role')
      or exists (
        select 1
          from pg_catalog.pg_roles
         where rolname = invoker
           and (rolsuper or rolbypassrls)
      )
    )
    and coalesce(auth.role(), '') = 'service_role';

  if not privileged then
    new.verified := false;
  end if;

  return new;
end;
$$;

revoke all on function public.guard_lfs_object_insert() from public, anon, authenticated;

create trigger lfs_objects_guard_insert
  before insert on public.lfs_objects
  for each row execute function public.guard_lfs_object_insert();

-- Staging ledger for presigned PUT uploads, quota checks, and orphan sweeps.
create table public.uploads (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  declared_by uuid not null references public.users (id) on delete restrict,
  sha256 text not null,
  declared_size bigint not null,
  observed_size bigint,
  path text not null,
  kind public.artifact_kind not null,
  declared_mime text,
  status text not null default 'uploading',
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint uploads_sha256_hex check (sha256 ~ '^[0-9a-f]{64}$'),
  constraint uploads_declared_size_nonnegative check (declared_size >= 0),
  constraint uploads_observed_size_nonnegative check (observed_size is null or observed_size >= 0),
  constraint uploads_path_length check (char_length(path) between 1 and 500),
  constraint uploads_status_allowed check (
    status in ('uploading', 'verifying', 'verified', 'rejected', 'expired')
  )
);

create index uploads_project_id_idx on public.uploads (project_id);
create index uploads_declared_by_idx on public.uploads (declared_by);
create index uploads_status_expires_at_idx on public.uploads (status, expires_at);

alter table public.uploads enable row level security;
alter table public.uploads force row level security;

revoke all on public.uploads from public, anon, authenticated, service_role;

create policy uploads_select_own
  on public.uploads
  for select
  to authenticated
  using (
    declared_by = (select auth.uid())
    or exists (
      select 1
        from public.projects
       where projects.id = uploads.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

grant select (
  id,
  project_id,
  declared_by,
  sha256,
  declared_size,
  observed_size,
  path,
  kind,
  declared_mime,
  status,
  expires_at,
  created_at
) on public.uploads to authenticated;
grant select, insert, update, delete on public.uploads to service_role;

-- Published project files linked to immutable object_blobs.
-- Takedown state lives here, never on object_blobs, so shared archival blobs
-- remain intact for derivative projects and audit history.
create table public.published_artifacts (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  commit_hash text not null,
  path text not null,
  oid text not null references public.object_blobs (oid) on delete restrict,
  size_bytes bigint not null,
  declared_mime text,
  kind public.artifact_kind not null,
  license public.project_license not null,
  language_code text not null default 'en',
  takedown_state public.takedown_state not null default 'live',
  takedown_notice text,
  created_at timestamptz not null default now(),
  constraint published_artifacts_unique_path unique (project_id, commit_hash, path),
  constraint published_artifacts_oid_hex check (oid ~ '^[0-9a-f]{64}$'),
  constraint published_artifacts_size_nonnegative check (size_bytes >= 0),
  constraint published_artifacts_path_length check (char_length(path) between 1 and 500),
  constraint published_artifacts_language_code_format check (language_code ~ '^[a-z]{2}$')
);

create index published_artifacts_project_id_idx on public.published_artifacts (project_id);
create index published_artifacts_commit_hash_idx on public.published_artifacts (commit_hash);
create index published_artifacts_oid_idx on public.published_artifacts (oid);
create index published_artifacts_project_takedown_idx
  on public.published_artifacts (project_id, takedown_state);

alter table public.published_artifacts enable row level security;
alter table public.published_artifacts force row level security;

revoke all on public.published_artifacts from public, anon, authenticated, service_role;

create or replace function public.guard_published_artifact()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  project_license public.project_license;
  project_exists boolean;
  commit_exists boolean;
begin
  if new.path is null
     or char_length(new.path) not between 1 and 500
     or left(new.path, 1) = '/'
     or right(new.path, 1) = '/'
     or position('//' in new.path) > 0
     or position('\' in new.path) > 0
     or new.path ~ '[\x00-\x1f\x7f]'
     or new.path ~ '(^|/)\.\.?(/|$)' then
    raise exception 'artifact path must be a safe relative path';
  end if;

  select true, projects.license
    into project_exists, project_license
    from public.projects as projects
   where projects.id = new.project_id;

  if not coalesce(project_exists, false) then
    raise exception 'project not found';
  end if;

  select exists (
    select 1
      from public.commits as commits
     where commits.project_id = new.project_id
       and commits.commit_hash = new.commit_hash
  ) into commit_exists;

  if not commit_exists then
    raise exception 'commit does not belong to the project';
  end if;

  new.license := coalesce(new.license, project_license);
  if new.license is null then
    raise exception 'project has no license yet';
  end if;

  new.language_code := coalesce(nullif(lower(btrim(new.language_code)), ''), 'en');
  return new;
end;
$$;

revoke all on function public.guard_published_artifact() from public, anon, authenticated;

create trigger published_artifacts_guard
  before insert or update on public.published_artifacts
  for each row execute function public.guard_published_artifact();

create or replace function public.sync_project_all_artifacts_taken_down()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_project uuid;
  total_count bigint;
  live_count bigint;
  all_down boolean;
begin
  if tg_op = 'DELETE' then
    target_project := old.project_id;
  else
    target_project := new.project_id;
  end if;

  select count(*),
         count(*) filter (where artifacts.takedown_state in ('live', 'restored'))
    into total_count, live_count
    from public.published_artifacts as artifacts
   where artifacts.project_id = target_project;

  -- Zero-artifact listed projects remain searchable; only hide when at least
  -- one artifact exists and none are live or restored.
  all_down := total_count > 0 and live_count = 0;

  perform set_config('stoa.allow_artifact_takedown_sync', 'on', true);
  update public.projects as projects
     set all_artifacts_taken_down = all_down
   where projects.id = target_project
     and projects.all_artifacts_taken_down is distinct from all_down;
  perform set_config('stoa.allow_artifact_takedown_sync', 'off', true);

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

revoke all on function public.sync_project_all_artifacts_taken_down() from public, anon, authenticated;

create trigger published_artifacts_sync_takedown
  after insert or update of takedown_state or delete on public.published_artifacts
  for each row execute function public.sync_project_all_artifacts_taken_down();

create policy published_artifacts_select
  on public.published_artifacts
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = published_artifacts.project_id
         and (
           projects.status in ('active', 'paused', 'open_foundation', 'completed')
           or projects.owner_id = (select auth.uid())
           or exists (
             select 1
               from public.users as staff
              where staff.id = (select auth.uid())
                and staff.role in ('moderator', 'admin')
           )
         )
    )
  );

grant select (
  id,
  project_id,
  commit_hash,
  path,
  oid,
  size_bytes,
  declared_mime,
  kind,
  license,
  language_code,
  takedown_state,
  takedown_notice,
  created_at
) on public.published_artifacts to anon, authenticated;
grant select, insert, update, delete on public.published_artifacts to service_role;
