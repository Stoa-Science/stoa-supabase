-- supabase/migrations/20261116185013_open_porch_review.sql
-- Phase 3: commit-anchored review threads, signed activity heartbeats, and OSF file links.
-- A root note must name a revision that already belongs to the same project.
-- Replies hang off that note and do not carry their own revision.
-- Heartbeat token hashes and signatures are not granted to the browser roles.

delete from public.review_threads
 where commit_hash is null
    or not exists (
      select 1
        from public.commits
       where commits.commit_hash = review_threads.commit_hash
         and commits.project_id = review_threads.project_id
    );

alter table public.review_threads
  add column parent_id uuid references public.review_threads (id) on delete cascade;

alter table public.review_threads
  add constraint review_threads_commit_fk
  foreign key (commit_hash) references public.commits (commit_hash) on delete restrict;

alter table public.review_threads
  add constraint review_threads_anchor check (
    (parent_id is null and commit_hash is not null)
    or (parent_id is not null and commit_hash is null)
  );

create index review_threads_parent_id_idx on public.review_threads (parent_id);

create type public.heartbeat_source as enum ('email', 'osf');

create type public.heartbeat_state as enum (
  'pending',
  'confirmed_active',
  'confirmed_paused',
  'recorded',
  'superseded'
);

create table public.activity_heartbeats (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  source public.heartbeat_source not null,
  state public.heartbeat_state not null,
  summary text not null,
  token_hash text unique,
  signature text not null,
  nonce text not null,
  delivery_id text,
  expires_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint heartbeats_summary_length check (char_length(summary) between 1 and 500),
  constraint heartbeats_token_hash_hex check (token_hash is null or token_hash ~ '^[0-9a-f]{64}$'),
  constraint heartbeats_signature_hex check (signature ~ '^[0-9a-f]{64}$'),
  constraint heartbeats_nonce_hex check (nonce ~ '^[0-9a-f]{32}$'),
  constraint heartbeats_delivery_length check (
    delivery_id is null or char_length(delivery_id) between 1 and 200
  ),
  constraint heartbeats_shape check (
    (
      source = 'osf'
      and token_hash is null
      and expires_at is null
      and state = 'recorded'
    )
    or (
      source = 'email'
      and token_hash is not null
      and expires_at is not null
      and state in ('pending', 'confirmed_active', 'confirmed_paused', 'superseded')
    )
  ),
  constraint activity_heartbeats_delivery_unique unique (project_id, delivery_id)
);

create index activity_heartbeats_project_idx
  on public.activity_heartbeats (project_id, created_at desc);

create table public.osf_files (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  osf_file_id text not null,
  name text not null,
  path text not null,
  size_bytes bigint,
  modified_at timestamptz,
  imported_at timestamptz not null default now(),
  constraint osf_files_project_file_unique unique (project_id, osf_file_id),
  constraint osf_files_name_length check (char_length(name) between 1 and 500),
  constraint osf_files_path_length check (char_length(path) between 1 and 1000),
  constraint osf_files_size_nonnegative check (size_bytes is null or size_bytes >= 0)
);

create index osf_files_project_idx on public.osf_files (project_id);

-- The desktop records revisions as the signed-in lead. A service-role caller may
-- name the author explicitly, which the Playwright helper does not need.
create or replace function public.set_commit_author()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') = 'service_role' then
    if new.author_id is null then
      raise exception 'a revision needs an author';
    end if;
    return new;
  end if;
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  new.author_id := auth.uid();
  return new;
end;
$$;

drop trigger if exists review_threads_set_author on public.review_threads;
drop function if exists public.set_review_author();

create or replace function public.guard_review_thread()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  parent public.review_threads;
  found_commit public.commits;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  new.author_id := auth.uid();
  new.status := 'open';

  if new.parent_id is null then
    if new.commit_hash is null then
      raise exception 'a review must name a revision';
    end if;
    select * into found_commit
      from public.commits
     where commit_hash = new.commit_hash
       and project_id = new.project_id;
    if not found then
      raise exception 'that revision is not on this project';
    end if;
  else
    select * into parent from public.review_threads where id = new.parent_id;
    if not found then
      raise exception 'that thread does not exist';
    end if;
    if parent.project_id is distinct from new.project_id then
      raise exception 'a reply must stay on the same project';
    end if;
    if parent.parent_id is not null then
      raise exception 'reply to the original note';
    end if;
    new.commit_hash := null;
    new.category := parent.category;
  end if;

  return new;
end;
$$;

create trigger review_threads_guard
  before insert on public.review_threads
  for each row execute function public.guard_review_thread();

-- Service role only. The edge function checks the signature before it calls this.
create or replace function public.record_osf_heartbeat(
  target_node text,
  target_summary text,
  target_signature text,
  target_nonce text,
  target_delivery text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  found_project public.projects;
  inserted public.activity_heartbeats;
begin
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    raise exception 'not allowed';
  end if;

  select * into found_project from public.projects where osf_node_id = target_node;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'unknown_node');
  end if;

  begin
    insert into public.activity_heartbeats (
      project_id,
      source,
      state,
      summary,
      signature,
      nonce,
      delivery_id
    )
    values (
      found_project.id,
      'osf',
      'recorded',
      target_summary,
      target_signature,
      target_nonce,
      target_delivery
    )
    returning * into inserted;
  exception
    when unique_violation then
      return jsonb_build_object('ok', true, 'duplicate', true, 'project_id', found_project.id);
  end;

  update public.projects
     set last_verified_at = now()
   where id = found_project.id;

  return jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'project_id', found_project.id,
    'heartbeat_id', inserted.id
  );
end;
$$;

-- Single-use email token. The raw token never lands in this function, only its hash.
create or replace function public.consume_heartbeat_token(
  target_hash text,
  target_nonce text,
  target_project uuid,
  choice text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  beat public.activity_heartbeats;
  next_status public.project_status;
begin
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    raise exception 'not allowed';
  end if;
  if choice not in ('active', 'paused') then
    raise exception 'choice must be active or paused';
  end if;

  update public.activity_heartbeats
     set state = case
           when choice = 'active' then 'confirmed_active'::public.heartbeat_state
           else 'confirmed_paused'::public.heartbeat_state
         end,
         consumed_at = now()
   where token_hash = target_hash
     and nonce = target_nonce
     and project_id = target_project
     and consumed_at is null
     and expires_at > now()
     and source = 'email'
     and state = 'pending'
  returning * into beat;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'used_or_expired');
  end if;

  select status into next_status from public.projects where id = beat.project_id;
  if choice = 'active' and next_status = 'paused' then
    next_status := 'active';
  elsif choice = 'paused' and next_status = 'active' then
    next_status := 'paused';
  end if;

  update public.projects
     set last_verified_at = now(),
         status = next_status
   where id = beat.project_id;

  return jsonb_build_object(
    'ok', true,
    'project_id', beat.project_id,
    'state', beat.state
  );
end;
$$;

alter table public.activity_heartbeats enable row level security;
alter table public.osf_files enable row level security;

create policy activity_heartbeats_select
  on public.activity_heartbeats
  for select
  to anon, authenticated
  using (
    state <> 'superseded'
    and exists (
      select 1
        from public.projects
       where projects.id = activity_heartbeats.project_id
         and (projects.status <> 'draft' or projects.owner_id = auth.uid())
    )
  );

create policy osf_files_select
  on public.osf_files
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and (projects.status <> 'draft' or projects.owner_id = auth.uid())
    )
  );

create policy osf_files_insert_own
  on public.osf_files
  for insert
  to authenticated
  with check (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and projects.owner_id = auth.uid()
    )
  );

create policy osf_files_update_own
  on public.osf_files
  for update
  to authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and projects.owner_id = auth.uid()
    )
  )
  with check (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and projects.owner_id = auth.uid()
    )
  );

create policy osf_files_delete_own
  on public.osf_files
  for delete
  to authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and projects.owner_id = auth.uid()
    )
  );

revoke all on public.activity_heartbeats from public, anon, authenticated;
revoke all on public.osf_files from public, anon, authenticated;
revoke all on function public.guard_review_thread() from public, anon, authenticated;
revoke all on function public.record_osf_heartbeat(text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.consume_heartbeat_token(text, text, uuid, text) from public, anon, authenticated;

grant select (id, project_id, source, state, summary, created_at)
  on public.activity_heartbeats to anon, authenticated;

grant select on public.osf_files to anon, authenticated;
grant insert (project_id, osf_file_id, name, path, size_bytes, modified_at)
  on public.osf_files to authenticated;
grant update (name, path, size_bytes, modified_at)
  on public.osf_files to authenticated;
grant delete on public.osf_files to authenticated;

grant insert (project_id, commit_hash, category, body, parent_id)
  on public.review_threads to authenticated;

grant execute on function public.record_osf_heartbeat(text, text, text, text, text) to service_role;
grant execute on function public.consume_heartbeat_token(text, text, uuid, text) to service_role;

-- The edge functions talk to the Data API as service_role. auto_expose_new_tables is off,
-- so those calls need explicit grants. Escrow columns stay off this list.
grant select (id, owner_id, title, status, osf_node_id, last_verified_at)
  on public.projects to service_role;
grant update (osf_node_id, status, last_verified_at) on public.projects to service_role;
grant select, insert on public.commits to service_role;
grant select, insert on public.review_threads to service_role;
grant select, insert, update, delete on public.activity_heartbeats to service_role;
grant select, insert, update, delete on public.osf_files to service_role;
