-- supabase/migrations/20261224181000_project_forks_and_lineage.sql
-- Per-project commit uniqueness for derivative studies, fork lineage on projects,
-- atomic fork_project RPC (preserving live/restored artifacts without duplicating
-- object_blobs), consent-gated project_contributors attribution, and public
-- researcher lookup.

-- 1. Move commits uniqueness from global (commit_hash) to (project_id, commit_hash)
--    so forked derivative studies can inherit upstream commit history.
alter table public.review_threads
  drop constraint review_threads_commit_fk;

alter table public.commits
  drop constraint commits_commit_hash_key;

alter table public.commits
  add constraint commits_project_commit_unique unique (project_id, commit_hash);

create index if not exists review_threads_project_commit_idx
  on public.review_threads using btree (project_id, commit_hash);

alter table public.review_threads
  add constraint review_threads_commit_fk
  foreign key (project_id, commit_hash)
  references public.commits (project_id, commit_hash)
  on delete restrict;

-- 2. Add immutable fork lineage columns on public.projects.
alter table public.projects
  add column forked_from_project_id uuid references public.projects (id) on delete set null,
  add column forked_from_commit_hash text;

alter table public.projects
  add constraint projects_no_self_fork check (forked_from_project_id is distinct from id),
  add constraint projects_forked_commit_hex check (
    forked_from_commit_hash is null or forked_from_commit_hash ~ '^[0-9a-f]{40,64}$'
  );

create index projects_forked_from_project_id_idx
  on public.projects using btree (forked_from_project_id);

grant select (forked_from_project_id, forked_from_commit_hash)
  on public.projects to anon, authenticated;
grant select (forked_from_project_id, forked_from_commit_hash)
  on public.projects to service_role;

-- 3. Guard fork copy state across project, commit, and LFS triggers.
create or replace function public.set_project_defaults()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  fork_flag boolean := coalesce(current_setting('stoa.allow_fork_copy', true), 'off') = 'on';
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
  if not fork_flag then
    new.forked_from_project_id := null;
    new.forked_from_commit_hash := null;
  end if;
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
  fork_flag boolean;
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
  fork_flag := coalesce(current_setting('stoa.allow_fork_copy', true), 'off') = 'on';

  if new.owner_id is distinct from old.owner_id then
    raise exception 'owner cannot be reassigned';
  end if;
  if new.repo_slug is distinct from old.repo_slug then
    raise exception 'project key cannot be changed';
  end if;
  if new.forked_from_project_id is distinct from old.forked_from_project_id then
    raise exception 'fork lineage cannot be changed';
  end if;
  if new.forked_from_commit_hash is distinct from old.forked_from_commit_hash then
    raise exception 'fork revision cannot be changed';
  end if;

  new.language_code := coalesce(nullif(lower(btrim(new.language_code)), ''), old.language_code);

  if not privileged then
    new.escrow_balance_usdc := old.escrow_balance_usdc;
    new.escrow_contract_address := old.escrow_contract_address;
    if not fork_flag then
      new.successor_project_id := old.successor_project_id;
    end if;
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

create or replace function public.set_commit_author()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
  fork_flag boolean := coalesce(current_setting('stoa.allow_fork_copy', true), 'off') = 'on';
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

  if privileged or fork_flag then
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

revoke all on function public.set_commit_author() from public, anon, authenticated;

create or replace function public.guard_lfs_object_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
  fork_flag boolean := coalesce(current_setting('stoa.allow_fork_copy', true), 'off') = 'on';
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

  if not privileged and not fork_flag then
    new.verified := false;
  end if;

  return new;
end;
$$;

revoke all on function public.guard_lfs_object_insert() from public, anon, authenticated;
grant select, insert, update on public.lfs_objects to service_role;

-- 4. Atomic fork_project RPC for derivative studies and Open Foundation adoption.
create or replace function public.fork_project(
  source_project_id uuid,
  new_title text default null,
  new_license public.project_license default null,
  adopt_foundation boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  caller_role public.user_role;
  source_project public.projects;
  head_commit text;
  resolved_title text;
  resolved_license public.project_license;
  created_project_id uuid;
begin
  if caller_id is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if source_project_id is null then
    raise exception 'source project is required';
  end if;

  if adopt_foundation then
    select *
      into source_project
      from public.projects as projects
     where projects.id = source_project_id
     for update;
  else
    select *
      into source_project
      from public.projects as projects
     where projects.id = source_project_id
     for share;
  end if;

  if not found then
    raise exception 'project not found';
  end if;

  if source_project.status not in ('active', 'paused', 'open_foundation', 'completed')
     or source_project.published_at is null
     or source_project.all_artifacts_taken_down
     or source_project.license is null then
    raise exception 'only listed open projects can be forked';
  end if;

  if source_project.license = 'cc-by-4.0'::public.project_license then
    if new_license is not null and new_license is distinct from 'cc-by-4.0'::public.project_license then
      raise exception 'derivatives of CC BY 4.0 projects must stay CC BY 4.0';
    end if;
    resolved_license := 'cc-by-4.0'::public.project_license;
  else
    resolved_license := coalesce(new_license, 'cc0-1.0'::public.project_license);
  end if;

  resolved_title := nullif(btrim(coalesce(new_title, '')), '');
  if resolved_title is null then
    resolved_title := left(source_project.title, 185) || ' (Derivative)';
  end if;
  if char_length(resolved_title) not between 1 and 200 then
    raise exception 'project title must be between 1 and 200 characters';
  end if;

  if adopt_foundation then
    if source_project.status is distinct from 'open_foundation'::public.project_status then
      raise exception 'only open foundation projects can be adopted';
    end if;
    if source_project.successor_project_id is not null then
      raise exception 'this open foundation already has a designated successor';
    end if;
    if source_project.owner_id = caller_id then
      raise exception 'project lead cannot adopt their own open foundation';
    end if;

    select users.role
      into caller_role
      from public.users as users
     where users.id = caller_id;

    if caller_role not in ('researcher'::public.user_role, 'moderator'::public.user_role, 'admin'::public.user_role) then
      raise exception 'ORCID verification is required to adopt an open foundation'
        using errcode = '42501';
    end if;
  end if;

  select commits.commit_hash
    into head_commit
    from public.commits as commits
   where commits.project_id = source_project.id
   order by commits.created_at desc, commits.id desc
   limit 1;

  perform set_config('stoa.allow_fork_copy', 'on', true);

  insert into public.projects (
    owner_id,
    title,
    plain_english_summary,
    technical_abstract,
    field_id,
    subfield_id,
    license,
    language_code,
    forked_from_project_id,
    forked_from_commit_hash
  ) values (
    caller_id,
    resolved_title,
    source_project.plain_english_summary,
    source_project.technical_abstract,
    source_project.field_id,
    source_project.subfield_id,
    resolved_license,
    source_project.language_code,
    source_project.id,
    head_commit
  )
  returning id into created_project_id;

  insert into public.commits (
    project_id,
    commit_hash,
    parent_hash,
    summary,
    author_id,
    is_milestone,
    created_at
  )
  select
    created_project_id,
    commits.commit_hash,
    commits.parent_hash,
    commits.summary,
    commits.author_id,
    commits.is_milestone,
    commits.created_at
    from public.commits as commits
   where commits.project_id = source_project.id
   order by commits.created_at asc, commits.id asc;

  insert into public.lfs_objects (
    oid,
    project_id,
    size_bytes,
    verified,
    created_at
  )
  select
    lfs.oid,
    created_project_id,
    lfs.size_bytes,
    lfs.verified,
    lfs.created_at
    from public.lfs_objects as lfs
   where lfs.project_id = source_project.id;

  -- Never copy under_review or taken_down artifacts into a derivative study.
  insert into public.published_artifacts (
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
  )
  select
    created_project_id,
    artifacts.commit_hash,
    artifacts.path,
    artifacts.oid,
    artifacts.size_bytes,
    artifacts.declared_mime,
    artifacts.kind,
    resolved_license,
    artifacts.language_code,
    'live'::public.takedown_state,
    null,
    artifacts.created_at
    from public.published_artifacts as artifacts
   where artifacts.project_id = source_project.id
     and artifacts.takedown_state in ('live'::public.takedown_state, 'restored'::public.takedown_state);

  if adopt_foundation then
    update public.projects
       set successor_project_id = created_project_id
     where id = source_project.id;
  end if;

  perform set_config('stoa.allow_fork_copy', 'off', true);
  return created_project_id;
exception
  when others then
    perform set_config('stoa.allow_fork_copy', 'off', true);
    raise;
end;
$$;

comment on function public.fork_project(uuid, text, public.project_license, boolean) is
  'Fork a listed open project into a draft derivative study inheriting commits, LFS pointers, and live/restored artifacts. Adopting an open_foundation project sets successor_project_id and requires an ORCID-verified researcher.';

revoke all on function public.fork_project(uuid, text, public.project_license, boolean) from public, anon, service_role;
grant execute on function public.fork_project(uuid, text, public.project_license, boolean) to authenticated;

-- 5. Recreate search_projects to include fork lineage columns.
drop function public.search_projects(
  text,
  text,
  text,
  public.project_status,
  numeric,
  timestamptz,
  uuid,
  integer,
  text
);

create function public.search_projects(
  search_text text default null,
  filter_field_slug text default null,
  filter_subfield_slug text default null,
  status_filter public.project_status default null,
  page_rank numeric default null,
  page_before timestamptz default null,
  page_before_id uuid default null,
  page_size integer default 20,
  filter_language_code text default null
)
returns table (
  id uuid,
  owner_id uuid,
  title text,
  plain_english_summary text,
  technical_abstract text,
  field_id uuid,
  subfield_id uuid,
  field_slug text,
  subfield_slug text,
  status public.project_status,
  license public.project_license,
  language_code text,
  published_at timestamptz,
  repo_slug text,
  successor_project_id uuid,
  forked_from_project_id uuid,
  forked_from_commit_hash text,
  osf_node_id text,
  last_verified_at timestamptz,
  created_at timestamptz,
  owner_name text,
  owner_affiliation text,
  hit_rank numeric
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  cleaned text := left(btrim(coalesce(search_text, '')), 200);
  query_terms pg_catalog.tsquery;
  limit_size integer := least(50, greatest(1, coalesce(page_size, 20)));
  want_field uuid;
  want_subfield uuid;
  want_language text := nullif(lower(btrim(coalesce(filter_language_code, ''))), '');
begin
  if filter_field_slug is not null and (
    char_length(filter_field_slug) > 80
    or filter_field_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
  ) then
    return;
  end if;

  if filter_subfield_slug is not null and (
    char_length(filter_subfield_slug) > 80
    or filter_subfield_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$'
  ) then
    return;
  end if;

  if want_language is not null and want_language !~ '^[a-z]{2}$' then
    return;
  end if;

  if status_filter is not null
     and status_filter not in ('active', 'paused', 'open_foundation', 'completed') then
    return;
  end if;

  if page_before is null and page_before_id is not null then
    return;
  end if;

  if page_before is not null and (page_before_id is null or page_rank is null) then
    return;
  end if;

  if filter_field_slug is not null then
    select nodes.id
      into want_field
      from public.taxonomy_nodes as nodes
     where nodes.slug = filter_field_slug
       and nodes.level = 'field';
    if want_field is null then
      return;
    end if;
  end if;

  if filter_subfield_slug is not null then
    select nodes.id
      into want_subfield
      from public.taxonomy_nodes as nodes
     where nodes.slug = filter_subfield_slug
       and nodes.level = 'subfield'
       and (want_field is null or nodes.parent_id = want_field);
    if want_subfield is null then
      return;
    end if;
  end if;

  if cleaned <> '' then
    query_terms := pg_catalog.websearch_to_tsquery('english', cleaned);
    if query_terms is null or query_terms = ''::pg_catalog.tsquery then
      return;
    end if;
  end if;

  return query
  select
    ranked.id,
    ranked.owner_id,
    ranked.title,
    ranked.plain_english_summary,
    ranked.technical_abstract,
    ranked.field_id,
    ranked.subfield_id,
    ranked.field_slug,
    ranked.subfield_slug,
    ranked.status,
    ranked.license,
    ranked.language_code,
    ranked.published_at,
    ranked.repo_slug,
    ranked.successor_project_id,
    ranked.forked_from_project_id,
    ranked.forked_from_commit_hash,
    ranked.osf_node_id,
    ranked.last_verified_at,
    ranked.created_at,
    ranked.owner_name,
    ranked.owner_affiliation,
    ranked.hit_rank
  from (
    select
      projects.id,
      projects.owner_id,
      projects.title,
      projects.plain_english_summary,
      projects.technical_abstract,
      projects.field_id,
      projects.subfield_id,
      field_node.slug as field_slug,
      subfield_node.slug as subfield_slug,
      projects.status,
      projects.license,
      projects.language_code,
      projects.published_at,
      projects.repo_slug,
      projects.successor_project_id,
      projects.forked_from_project_id,
      projects.forked_from_commit_hash,
      projects.osf_node_id,
      projects.last_verified_at,
      projects.created_at,
      owners.full_name as owner_name,
      owners.affiliation as owner_affiliation,
      case
        when query_terms is null then 0::numeric
        else round(pg_catalog.ts_rank(projects.search_vector, query_terms)::numeric, 6)
      end as hit_rank
    from public.projects as projects
    join public.taxonomy_nodes as field_node
      on field_node.id = projects.field_id
    left join public.taxonomy_nodes as subfield_node
      on subfield_node.id = projects.subfield_id
    left join public.users as owners
      on owners.id = projects.owner_id
    where projects.status in ('active', 'paused', 'open_foundation', 'completed')
      and projects.status <> 'halted'
      and projects.published_at is not null
      and not projects.all_artifacts_taken_down
      and (status_filter is null or projects.status = status_filter)
      and (want_field is null or projects.field_id = want_field)
      and (want_subfield is null or projects.subfield_id = want_subfield)
      and (want_language is null or projects.language_code = want_language)
      and (
        query_terms is null
        or projects.search_vector @@ query_terms
      )
  ) as ranked
  where page_before is null
     or (ranked.hit_rank, ranked.created_at, ranked.id)
        < (page_rank, page_before, page_before_id)
  order by ranked.hit_rank desc, ranked.created_at desc, ranked.id desc
  limit limit_size;
end;
$$;

comment on function public.search_projects(
  text,
  text,
  text,
  public.project_status,
  numeric,
  timestamptz,
  uuid,
  integer,
  text
) is 'Listed porch search with lineage fields and optional language filter. Drafts, halted, and fully-taken-down projects are omitted.';

revoke all on function public.search_projects(
  text,
  text,
  text,
  public.project_status,
  numeric,
  timestamptz,
  uuid,
  integer,
  text
) from public;
grant execute on function public.search_projects(
  text,
  text,
  text,
  public.project_status,
  numeric,
  timestamptz,
  uuid,
  integer,
  text
) to anon, authenticated;
