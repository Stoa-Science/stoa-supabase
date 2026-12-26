-- supabase/migrations/20261116140000_initial_schema.sql
-- Initial Stoa schema. Row level security is mandatory on every public table.
-- lfs_objects uses a composite primary key (project_id, oid). The product spec
-- lists oid alone as the primary key, but Open Foundations must let a derivative
-- study reference the same content-addressed object. A global oid key would block that.

create type public.user_role as enum ('donor', 'researcher', 'moderator', 'admin');
create type public.project_status as enum (
  'draft',
  'active',
  'paused',
  'open_foundation',
  'halted',
  'completed'
);
create type public.review_category as enum (
  'peer_review',
  'reproducibility_check',
  'fraud_flag',
  'question'
);
create type public.review_status as enum ('open', 'resolved', 'escalated');
create type public.donation_status as enum ('pending', 'escrowed', 'cascaded', 'refunded');

create table public.users (
  id uuid primary key references auth.users (id) on delete cascade,
  orcid_id text unique,
  full_name text not null default '',
  affiliation text,
  bio text not null default '',
  role public.user_role not null default 'donor',
  stripe_connect_account_id text
);

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.users (id) on delete cascade,
  title text not null,
  plain_english_summary text not null default '',
  technical_abstract text not null default '',
  discipline text not null default '',
  status public.project_status not null default 'draft',
  repo_slug text not null unique,
  escrow_contract_address text unique,
  escrow_balance_usdc numeric(20, 6) not null default 0,
  successor_project_id uuid references public.projects (id) on delete set null,
  osf_node_id text unique,
  last_verified_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint projects_title_length check (char_length(title) between 1 and 200),
  constraint projects_escrow_nonnegative check (escrow_balance_usdc >= 0),
  constraint projects_no_self_successor check (successor_project_id is distinct from id)
);

create table public.commits (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  commit_hash text not null unique,
  parent_hash text,
  summary text not null,
  author_id uuid not null references public.users (id) on delete restrict,
  is_milestone boolean not null default false,
  created_at timestamptz not null default now(),
  constraint commits_hash_hex check (commit_hash ~ '^[0-9a-f]{40,64}$')
);

create table public.lfs_objects (
  oid text not null,
  project_id uuid not null references public.projects (id) on delete cascade,
  size_bytes bigint not null,
  verified boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (project_id, oid),
  constraint lfs_objects_oid_hex check (oid ~ '^[0-9a-f]{64}$'),
  constraint lfs_objects_size_nonnegative check (size_bytes >= 0)
);

create table public.review_threads (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  commit_hash text,
  author_id uuid not null references public.users (id) on delete restrict,
  category public.review_category not null,
  body text not null,
  status public.review_status not null default 'open',
  created_at timestamptz not null default now(),
  constraint review_threads_body_length check (char_length(body) between 1 and 20000)
);

create table public.donations (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  donor_id uuid references public.users (id) on delete set null,
  amount_usd numeric(12, 2) not null,
  fee_covered_by_donor boolean not null default false,
  tx_hash text unique,
  status public.donation_status not null default 'pending',
  created_at timestamptz not null default now(),
  constraint donations_amount_nonnegative check (amount_usd >= 0)
);

create index projects_owner_id_idx on public.projects (owner_id);
create index projects_status_idx on public.projects (status);
create index commits_project_id_idx on public.commits (project_id);
create index review_threads_project_id_idx on public.review_threads (project_id, created_at desc);
create index donations_project_id_idx on public.donations (project_id);

-- Slugs are server-owned so two drafts cannot claim the same public key.
create or replace function public.slugify(input text)
returns text
language sql
immutable
set search_path = ''
as $$
  select trim(both '-' from regexp_replace(lower(coalesce(input, '')), '[^a-z0-9]+', '-', 'g'));
$$;

create or replace function public.unique_repo_slug(title text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  base text := public.slugify(title);
  candidate text;
  suffix integer := 1;
begin
  if base is null or base = '' then
    base := 'project';
  end if;
  candidate := base;
  while exists (select 1 from public.projects where repo_slug = candidate) loop
    suffix := suffix + 1;
    candidate := base || '-' || suffix::text;
  end loop;
  return candidate;
end;
$$;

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
  if new.last_verified_at is null then
    new.last_verified_at := now();
  end if;
  return new;
end;
$$;

create trigger projects_set_defaults
  before insert on public.projects
  for each row execute function public.set_project_defaults();

create or replace function public.guard_project_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.owner_id is distinct from old.owner_id then
    raise exception 'owner cannot be reassigned';
  end if;
  if new.repo_slug is distinct from old.repo_slug then
    raise exception 'project key cannot be changed';
  end if;
  -- auth.role() reads the JWT, so it stays correct inside a security definer function.
  -- The service role is the only caller allowed to move escrow or adoption state.
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    new.escrow_balance_usdc := old.escrow_balance_usdc;
    new.escrow_contract_address := old.escrow_contract_address;
    new.successor_project_id := old.successor_project_id;
    if new.status in ('halted', 'open_foundation')
       and new.status is distinct from old.status then
      raise exception 'that status is set by Stoa, not by the project lead';
    end if;
  end if;
  return new;
end;
$$;

create trigger projects_guard_update
  before update on public.projects
  for each row execute function public.guard_project_update();

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.users (id, full_name, role)
  values (
    new.id,
    coalesce(
      nullif(new.raw_user_meta_data ->> 'full_name', ''),
      nullif(new.raw_user_meta_data ->> 'name', ''),
      nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
      'Researcher'
    ),
    'donor'
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create or replace function public.handle_new_identity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  orcid text;
begin
  if new.provider is distinct from 'custom:orcid' then
    return new;
  end if;

  orcid := nullif(new.identity_data ->> 'sub', '');
  if orcid is null then
    orcid := nullif(new.identity_data ->> 'orcid', '');
  end if;
  if orcid is null then
    return new;
  end if;

  update public.users
     set orcid_id = orcid,
         role = case
           when role in ('moderator', 'admin') then role
           else 'researcher'::public.user_role
         end
   where id = new.user_id
     and (orcid_id is distinct from orcid or role = 'donor');

  return new;
end;
$$;

create trigger on_auth_identity_created
  after insert on auth.identities
  for each row execute function public.handle_new_identity();

create or replace function public.sync_my_orcid()
returns public.users
language plpgsql
security definer
set search_path = ''
as $$
declare
  orcid text;
  result public.users;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  select nullif(identity_data ->> 'sub', '')
    into orcid
    from auth.identities
   where user_id = auth.uid()
     and provider = 'custom:orcid'
   limit 1;

  if orcid is not null then
    update public.users
       set orcid_id = orcid,
           role = case
             when role in ('moderator', 'admin') then role
             else 'researcher'::public.user_role
           end
     where id = auth.uid();
  end if;

  select * into result from public.users where id = auth.uid();
  return result;
end;
$$;

create or replace function public.project_escrow_balance(target_project uuid)
returns numeric
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  found_project public.projects;
begin
  select * into found_project from public.projects where id = target_project;
  if not found then
    return null;
  end if;
  -- Draft balances stay private. Everything else is read live and is not a cache key.
  if found_project.status = 'draft' and found_project.owner_id is distinct from auth.uid() then
    return null;
  end if;
  return found_project.escrow_balance_usdc;
end;
$$;

create or replace function public.set_review_author()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  new.author_id := auth.uid();
  return new;
end;
$$;

create trigger review_threads_set_author
  before insert on public.review_threads
  for each row execute function public.set_review_author();

alter table public.users enable row level security;
alter table public.projects enable row level security;
alter table public.commits enable row level security;
alter table public.lfs_objects enable row level security;
alter table public.review_threads enable row level security;
alter table public.donations enable row level security;

create policy users_select_public
  on public.users
  for select
  to anon, authenticated
  using (true);

create policy users_update_self
  on public.users
  for update
  to authenticated
  using (id = auth.uid())
  with check (
    id = auth.uid()
    and role = (select users.role from public.users where users.id = auth.uid())
    and orcid_id is not distinct from (select users.orcid_id from public.users where users.id = auth.uid())
    and stripe_connect_account_id is not distinct from (
      select users.stripe_connect_account_id from public.users where users.id = auth.uid()
    )
  );

create policy projects_select
  on public.projects
  for select
  to anon, authenticated
  using (status <> 'draft' or owner_id = auth.uid());

create policy projects_insert_own
  on public.projects
  for insert
  to authenticated
  with check (owner_id = auth.uid() and status = 'draft');

create policy projects_update_own
  on public.projects
  for update
  to authenticated
  using (owner_id = auth.uid())
  with check (
    owner_id = auth.uid()
    and status in ('draft', 'active', 'paused', 'completed')
  );

create policy commits_select
  on public.commits
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = commits.project_id
         and (projects.status <> 'draft' or projects.owner_id = auth.uid())
    )
  );

create policy lfs_objects_select
  on public.lfs_objects
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = lfs_objects.project_id
         and (projects.status <> 'draft' or projects.owner_id = auth.uid())
    )
  );

create policy review_threads_select
  on public.review_threads
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = review_threads.project_id
         and projects.status <> 'draft'
    )
  );

create policy review_threads_insert
  on public.review_threads
  for insert
  to authenticated
  with check (
    author_id = auth.uid()
    and exists (
      select 1
        from public.projects
       where projects.id = review_threads.project_id
         and projects.status <> 'draft'
    )
  );

create policy donations_select_involved
  on public.donations
  for select
  to authenticated
  using (
    donor_id = auth.uid()
    or exists (
      select 1
        from public.projects
       where projects.id = donations.project_id
         and projects.owner_id = auth.uid()
    )
  );

revoke all on all tables in schema public from public, anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;

grant select (id, orcid_id, full_name, affiliation, bio, role)
  on public.users to anon, authenticated;
grant update (full_name, affiliation, bio)
  on public.users to authenticated;

grant select (
  id,
  owner_id,
  title,
  plain_english_summary,
  technical_abstract,
  discipline,
  status,
  repo_slug,
  successor_project_id,
  osf_node_id,
  last_verified_at,
  created_at
) on public.projects to anon, authenticated;

grant insert (title, plain_english_summary, technical_abstract, discipline)
  on public.projects to authenticated;
grant update (title, plain_english_summary, technical_abstract, discipline, status, osf_node_id)
  on public.projects to authenticated;

grant select on public.commits to anon, authenticated;
grant select on public.lfs_objects to anon, authenticated;
grant select on public.review_threads to anon, authenticated;
grant insert (project_id, commit_hash, category, body)
  on public.review_threads to authenticated;
grant select on public.donations to authenticated;

-- Security definer functions stay closed, then the two client-facing ones are opened.
grant execute on function public.sync_my_orcid() to authenticated;
grant execute on function public.project_escrow_balance(uuid) to anon, authenticated;
