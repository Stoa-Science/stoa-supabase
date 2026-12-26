-- supabase/migrations/20261224161501_moderation_and_language_search.sql
-- Authenticated content_reports, append-only moderation_actions, transactional
-- apply_moderation_action RPC, and language-aware porch search.

create type public.moderation_action_kind as enum (
  'takedown',
  'restore',
  'halt_project',
  'unhalt_project',
  'dismiss_report'
);

-- Authenticated abuse and concern reports (staging-switched in UI/Edge Functions).
create table public.content_reports (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  artifact_id uuid references public.published_artifacts (id) on delete cascade,
  reporter_id uuid not null references public.users (id) on delete restrict,
  category text not null,
  body text not null,
  report_hash text not null,
  status text not null default 'open',
  created_at timestamptz not null default now(),
  constraint content_reports_category_allowed check (
    category in ('copyright', 'privacy', 'safety', 'spam', 'misconduct', 'other')
  ),
  constraint content_reports_body_length check (char_length(body) between 20 and 4000),
  constraint content_reports_status_allowed check (
    status in ('open', 'reviewing', 'resolved', 'dismissed')
  )
);

create unique index content_reports_dedupe_uidx
  on public.content_reports (
    project_id,
    coalesce(artifact_id, '00000000-0000-0000-0000-000000000000'::uuid),
    report_hash
  );

create index content_reports_project_id_idx on public.content_reports (project_id);
create index content_reports_artifact_id_idx on public.content_reports (artifact_id);
create index content_reports_reporter_created_idx
  on public.content_reports (reporter_id, created_at desc);
create index content_reports_status_created_idx
  on public.content_reports (status, created_at desc);

alter table public.content_reports enable row level security;
alter table public.content_reports force row level security;

revoke all on public.content_reports from public, anon, authenticated, service_role;

create or replace function public.guard_content_report_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recent_count bigint;
  artifact_matches boolean;
  normalized_body text;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  new.reporter_id := auth.uid();
  new.status := 'open';
  new.body := btrim(coalesce(new.body, ''));

  if new.artifact_id is not null then
    select exists (
      select 1
        from public.published_artifacts as artifacts
       where artifacts.id = new.artifact_id
         and artifacts.project_id = new.project_id
    ) into artifact_matches;

    if not artifact_matches then
      raise exception 'artifact does not belong to the project';
    end if;
  end if;

  select count(*)
    into recent_count
    from public.content_reports as reports
   where reports.reporter_id = new.reporter_id
     and reports.created_at >= now() - interval '10 minutes';

  if recent_count >= 10 then
    raise exception 'too many reports submitted; please wait before reporting again';
  end if;

  normalized_body := lower(regexp_replace(new.body, '\s+', ' ', 'g'));
  new.report_hash := encode(
    pg_catalog.sha256(
      convert_to(
        new.project_id::text
          || '|'
          || coalesce(new.artifact_id::text, '')
          || '|'
          || new.reporter_id::text
          || '|'
          || new.category
          || '|'
          || normalized_body,
        'utf8'
      )
    ),
    'hex'
  );

  return new;
end;
$$;

revoke all on function public.guard_content_report_insert() from public, anon, authenticated;

create trigger content_reports_guard_insert
  before insert on public.content_reports
  for each row execute function public.guard_content_report_insert();

create policy content_reports_insert
  on public.content_reports
  for insert
  to authenticated
  with check (
    reporter_id = (select auth.uid())
    and exists (
      select 1
        from public.projects
       where projects.id = content_reports.project_id
         and projects.status in ('active', 'paused', 'open_foundation', 'completed')
    )
  );

create policy content_reports_select
  on public.content_reports
  for select
  to authenticated
  using (
    reporter_id = (select auth.uid())
    or exists (
      select 1
        from public.users as staff
       where staff.id = (select auth.uid())
         and staff.role in ('moderator', 'admin')
    )
  );

grant select (
  id,
  project_id,
  artifact_id,
  reporter_id,
  category,
  body,
  status,
  created_at
) on public.content_reports to authenticated;
grant insert (project_id, artifact_id, category, body)
  on public.content_reports to authenticated;
grant select, insert, update on public.content_reports to service_role;

-- Append-only moderation audit log. All moderator changes flow through
-- apply_moderation_action so state transitions and audit rows stay atomic.
create table public.moderation_actions (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  artifact_id uuid references public.published_artifacts (id) on delete restrict,
  report_id uuid references public.content_reports (id) on delete set null,
  actor_id uuid not null references public.users (id) on delete restrict,
  kind public.moderation_action_kind not null,
  reason text not null,
  public_notice text,
  created_at timestamptz not null default now(),
  constraint moderation_actions_reason_length check (char_length(reason) between 10 and 4000)
);

create index moderation_actions_project_id_idx on public.moderation_actions (project_id);
create index moderation_actions_artifact_id_idx on public.moderation_actions (artifact_id);
create index moderation_actions_report_id_idx on public.moderation_actions (report_id);
create index moderation_actions_actor_id_idx on public.moderation_actions (actor_id);

alter table public.moderation_actions enable row level security;
alter table public.moderation_actions force row level security;

revoke all on public.moderation_actions from public, anon, authenticated, service_role;

create or replace function public.guard_moderation_actions_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'moderation_actions is append-only';
end;
$$;

revoke all on function public.guard_moderation_actions_immutable() from public, anon, authenticated;

create trigger moderation_actions_immutable
  before update or delete on public.moderation_actions
  for each row execute function public.guard_moderation_actions_immutable();

create policy moderation_actions_select_staff
  on public.moderation_actions
  for select
  to authenticated
  using (
    exists (
      select 1
        from public.users as staff
       where staff.id = (select auth.uid())
         and staff.role in ('moderator', 'admin')
    )
  );

grant select (
  id,
  project_id,
  artifact_id,
  report_id,
  actor_id,
  kind,
  reason,
  public_notice,
  created_at
) on public.moderation_actions to authenticated;
grant select, insert on public.moderation_actions to service_role;

create or replace function public.apply_moderation_action(
  target_project_id uuid,
  action_kind public.moderation_action_kind,
  action_reason text,
  target_artifact_id uuid default null,
  target_report_id uuid default null,
  action_public_notice text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  caller_role public.user_role;
  locked_project public.projects;
  cleaned_reason text := btrim(coalesce(action_reason, ''));
  cleaned_notice text := nullif(btrim(coalesce(action_public_notice, '')), '');
  report_matches boolean;
  artifact_matches boolean;
  new_action_id uuid;
begin
  if caller_id is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select users.role
    into caller_role
    from public.users as users
   where users.id = caller_id;

  if caller_role not in ('moderator', 'admin') then
    raise exception 'moderator or admin role required' using errcode = '42501';
  end if;

  if char_length(cleaned_reason) not between 10 and 4000 then
    raise exception 'moderation reason must be between 10 and 4000 characters';
  end if;

  select *
    into locked_project
    from public.projects as projects
   where projects.id = target_project_id
   for update;

  if not found then
    raise exception 'project not found';
  end if;

  if target_report_id is not null then
    select exists (
      select 1
        from public.content_reports as reports
       where reports.id = target_report_id
         and reports.project_id = target_project_id
    ) into report_matches;

    if not report_matches then
      raise exception 'report does not belong to the project';
    end if;
  end if;

  if action_kind in ('takedown', 'restore') then
    if target_artifact_id is null then
      raise exception 'target artifact is required for takedown or restore';
    end if;

    select exists (
      select 1
        from public.published_artifacts as artifacts
       where artifacts.id = target_artifact_id
         and artifacts.project_id = target_project_id
    ) into artifact_matches;

    if not artifact_matches then
      raise exception 'artifact does not belong to the project';
    end if;

    if action_kind = 'takedown' then
      cleaned_notice := coalesce(cleaned_notice, 'This file was removed following moderation review.');
      update public.published_artifacts
         set takedown_state = 'taken_down',
             takedown_notice = cleaned_notice
       where id = target_artifact_id;
    else
      cleaned_notice := null;
      update public.published_artifacts
         set takedown_state = 'restored',
             takedown_notice = null
       where id = target_artifact_id;
    end if;

    if target_report_id is not null then
      update public.content_reports
         set status = 'resolved'
       where id = target_report_id;
    end if;

  elsif action_kind = 'halt_project' then
    perform set_config('stoa.allow_moderation_project_status', 'on', true);
    update public.projects
       set status = 'halted'
     where id = target_project_id;
    perform set_config('stoa.allow_moderation_project_status', 'off', true);

    if target_report_id is not null then
      update public.content_reports
         set status = 'resolved'
       where id = target_report_id;
    end if;

  elsif action_kind = 'unhalt_project' then
    if locked_project.status is distinct from 'halted' then
      raise exception 'project is not halted';
    end if;

    perform set_config('stoa.allow_moderation_project_status', 'on', true);
    update public.projects
       set status = case
         when locked_project.published_at is not null then 'active'::public.project_status
         else 'draft'::public.project_status
       end
     where id = target_project_id;
    perform set_config('stoa.allow_moderation_project_status', 'off', true);

    if target_report_id is not null then
      update public.content_reports
         set status = 'resolved'
       where id = target_report_id;
    end if;

  elsif action_kind = 'dismiss_report' then
    if target_report_id is null then
      raise exception 'target report is required to dismiss a report';
    end if;

    update public.content_reports
       set status = 'dismissed'
     where id = target_report_id;
  end if;

  insert into public.moderation_actions (
    project_id,
    artifact_id,
    report_id,
    actor_id,
    kind,
    reason,
    public_notice
  ) values (
    target_project_id,
    target_artifact_id,
    target_report_id,
    caller_id,
    action_kind,
    cleaned_reason,
    cleaned_notice
  )
  returning id into new_action_id;

  return new_action_id;
end;
$$;

revoke all on function public.apply_moderation_action(
  uuid,
  public.moderation_action_kind,
  text,
  uuid,
  uuid,
  text
) from public, anon, service_role;
grant execute on function public.apply_moderation_action(
  uuid,
  public.moderation_action_kind,
  text,
  uuid,
  uuid,
  text
) to authenticated;

-- Recreate porch search with optional language filter and explicit exclusion of
-- unpublished, halted, and fully-taken-down projects.
drop function public.search_projects(
  text,
  text,
  text,
  public.project_status,
  numeric,
  timestamptz,
  uuid,
  integer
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
) is 'Listed porch search. Matches title, plain summary, and abstract with optional language filter. Drafts, halted, and fully-taken-down projects are omitted.';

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
