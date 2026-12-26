-- supabase/migrations/20261203115438_porch_search.sql
-- Link each project to a field (and an optional subfield), then index the
-- public listing text. Drafts and halted projects are not in the index.
-- Search reads through the caller's row level security.

alter table public.projects
  add column field_id uuid,
  add column subfield_id uuid;

update public.projects as projects
   set field_id = (
     select nodes.id
       from public.taxonomy_nodes as nodes
      where nodes.slug = public.legacy_discipline_field_slug(projects.discipline)
        and nodes.level = 'field'
   )
 where projects.field_id is null;

do $$
begin
  if exists (select 1 from public.projects where field_id is null) then
    raise exception 'a project could not be mapped to a field';
  end if;
end;
$$;

alter table public.projects
  alter column field_id set not null;

alter table public.projects
  add constraint projects_field_id_fkey
    foreign key (field_id) references public.taxonomy_nodes (id) on delete restrict,
  add constraint projects_subfield_id_fkey
    foreign key (subfield_id) references public.taxonomy_nodes (id) on delete restrict;

alter table public.projects
  drop column discipline;

-- Title weighs most, then the plain-language summary, then the abstract.
-- Anything that is not listed stores a null vector, so drafts and halted
-- projects cannot match a search even if a caller can read the row.
alter table public.projects
  add column search_vector tsvector
  generated always as (
    case
      when status in ('active', 'paused', 'open_foundation', 'completed') then
        setweight(to_tsvector('english', coalesce(title, '')), 'A')
        || setweight(to_tsvector('english', coalesce(plain_english_summary, '')), 'B')
        || setweight(to_tsvector('english', coalesce(technical_abstract, '')), 'C')
      else null
    end
  ) stored;

create index projects_field_id_idx on public.projects (field_id);
create index projects_subfield_id_idx on public.projects (subfield_id);

-- Active rows in one field are the pool a later field grant can split.
create index projects_active_field_idx
  on public.projects (field_id, id)
  where status = 'active';

create index projects_listed_created_idx
  on public.projects (created_at desc, id desc)
  where status in ('active', 'paused', 'open_foundation', 'completed');

create index projects_search_vector_idx
  on public.projects using gin (search_vector)
  where status in ('active', 'paused', 'open_foundation', 'completed');

create or replace function public.guard_project_taxonomy()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  field_level public.taxonomy_level;
  subfield_level public.taxonomy_level;
  subfield_parent uuid;
begin
  select nodes.level
    into field_level
    from public.taxonomy_nodes as nodes
   where nodes.id = new.field_id;

  if field_level is distinct from 'field' then
    raise exception 'field must be a field';
  end if;

  if new.subfield_id is null then
    return new;
  end if;

  select nodes.level, nodes.parent_id
    into subfield_level, subfield_parent
    from public.taxonomy_nodes as nodes
   where nodes.id = new.subfield_id;

  if subfield_level is distinct from 'subfield'
     or subfield_parent is distinct from new.field_id then
    raise exception 'subfield must belong to the field';
  end if;

  return new;
end;
$$;

create trigger projects_guard_taxonomy
  before insert or update of field_id, subfield_id on public.projects
  for each row execute function public.guard_project_taxonomy();

create or replace function public.search_projects(
  search_text text default null,
  filter_field_slug text default null,
  filter_subfield_slug text default null,
  status_filter public.project_status default null,
  page_rank numeric default null,
  page_before timestamptz default null,
  page_before_id uuid default null,
  page_size integer default 20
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
      and (status_filter is null or projects.status = status_filter)
      and (want_field is null or projects.field_id = want_field)
      and (want_subfield is null or projects.subfield_id = want_subfield)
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

comment on function public.search_projects(text, text, text, public.project_status, numeric, timestamptz, uuid, integer) is
  'Listed porch search. Matches title, plain summary, and abstract. Drafts and halted projects are omitted.';

revoke all on function public.guard_project_taxonomy() from public, anon, authenticated;
revoke all on function public.search_projects(text, text, text, public.project_status, numeric, timestamptz, uuid, integer) from public;
grant execute on function public.search_projects(text, text, text, public.project_status, numeric, timestamptz, uuid, integer) to anon, authenticated;

grant select (field_id, subfield_id, search_vector)
  on public.projects to anon, authenticated;
grant insert (field_id, subfield_id)
  on public.projects to authenticated;
grant update (field_id, subfield_id)
  on public.projects to authenticated;
