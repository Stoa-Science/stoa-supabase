-- supabase/migrations/20261224181001_project_contributors.sql
-- Consent-gated co-author attribution and public researcher lookup.

-- 6. Consent-gated co-author and contributor attribution.
create type public.contributor_role as enum ('co_author', 'contributor');
create type public.contributor_status as enum ('invited', 'accepted', 'declined');

create table public.project_contributors (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  user_id uuid not null references public.users (id) on delete cascade,
  invited_by uuid not null references public.users (id) on delete restrict,
  role public.contributor_role not null default 'co_author',
  status public.contributor_status not null default 'invited',
  credit_order integer not null default 1,
  contribution_note text not null default '',
  created_at timestamptz not null default now(),
  responded_at timestamptz,
  constraint project_contributors_unique unique (project_id, user_id),
  constraint project_contributors_credit_order_range check (credit_order between 1 and 500),
  constraint project_contributors_note_length check (char_length(contribution_note) <= 300)
);

create index project_contributors_user_status_idx
  on public.project_contributors using btree (user_id, status);
create index project_contributors_invited_by_idx
  on public.project_contributors using btree (invited_by);

comment on table public.project_contributors is
  'Consent-gated co-author and contributor attribution. Only the project lead invites; only the invited person can accept or decline.';

create or replace function public.guard_project_contributor()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
  caller_id uuid := auth.uid();
  project_owner uuid;
  project_state public.project_status;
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

  if privileged then
    new.contribution_note := btrim(coalesce(new.contribution_note, ''));
    return new;
  end if;

  if caller_id is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select projects.owner_id, projects.status
    into project_owner, project_state
    from public.projects as projects
   where projects.id = new.project_id;

  if not found then
    raise exception 'project not found';
  end if;

  if tg_op = 'INSERT' then
    if project_owner is distinct from caller_id then
      raise exception 'only the project lead can invite contributors' using errcode = '42501';
    end if;
    if project_state = 'halted'::public.project_status then
      raise exception 'cannot invite contributors to a halted project';
    end if;
    if new.user_id = project_owner then
      raise exception 'project lead is already credited as lead author';
    end if;
    new.invited_by := caller_id;
    new.status := 'invited'::public.contributor_status;
    new.responded_at := null;
    new.contribution_note := btrim(coalesce(new.contribution_note, ''));
    return new;
  end if;

  -- UPDATE path: lock identity columns.
  if new.project_id is distinct from old.project_id
     or new.user_id is distinct from old.user_id
     or new.invited_by is distinct from old.invited_by
     or new.created_at is distinct from old.created_at then
    raise exception 'contributor identity cannot be reassigned';
  end if;

  if caller_id = old.user_id then
    -- Invitee may only transition consent status; owner-managed fields stay locked.
    new.role := old.role;
    new.credit_order := old.credit_order;
    new.contribution_note := old.contribution_note;
    if new.status is distinct from old.status then
      if not (
        (old.status = 'invited'::public.contributor_status and new.status in ('accepted'::public.contributor_status, 'declined'::public.contributor_status))
        or (old.status = 'accepted'::public.contributor_status and new.status = 'declined'::public.contributor_status)
      ) then
        raise exception 'invalid contributor status change';
      end if;
      new.responded_at := now();
    else
      new.responded_at := old.responded_at;
    end if;
    return new;
  end if;

  if caller_id = project_owner then
    if new.status is distinct from old.status then
      raise exception 'only the invited contributor can accept or decline' using errcode = '42501';
    end if;
    new.responded_at := old.responded_at;
    new.contribution_note := btrim(coalesce(new.contribution_note, ''));
    return new;
  end if;

  raise exception 'not allowed' using errcode = '42501';
end;
$$;

revoke all on function public.guard_project_contributor() from public, anon, authenticated;

create trigger project_contributors_guard
  before insert or update on public.project_contributors
  for each row execute function public.guard_project_contributor();

alter table public.project_contributors enable row level security;
alter table public.project_contributors force row level security;

revoke all on public.project_contributors from public, anon, authenticated, service_role;

create policy project_contributors_select
  on public.project_contributors
  for select
  to anon, authenticated
  using (
    (
      status = 'accepted'
      and exists (
        select 1
          from public.projects as projects
         where projects.id = project_contributors.project_id
           and projects.status <> 'draft'
      )
    )
    or user_id = (select auth.uid())
    or exists (
      select 1
        from public.projects as projects
       where projects.id = project_contributors.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

create policy project_contributors_insert_owner
  on public.project_contributors
  for insert
  to authenticated
  with check (
    exists (
      select 1
        from public.projects as projects
       where projects.id = project_contributors.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

create policy project_contributors_update_involved
  on public.project_contributors
  for update
  to authenticated
  using (
    user_id = (select auth.uid())
    or exists (
      select 1
        from public.projects as projects
       where projects.id = project_contributors.project_id
         and projects.owner_id = (select auth.uid())
    )
  )
  with check (
    user_id = (select auth.uid())
    or exists (
      select 1
        from public.projects as projects
       where projects.id = project_contributors.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

create policy project_contributors_delete_involved
  on public.project_contributors
  for delete
  to authenticated
  using (
    user_id = (select auth.uid())
    or exists (
      select 1
        from public.projects as projects
       where projects.id = project_contributors.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

grant select on public.project_contributors to anon, authenticated;
grant insert (project_id, user_id, role, credit_order, contribution_note)
  on public.project_contributors to authenticated;
grant update (role, credit_order, contribution_note, status)
  on public.project_contributors to authenticated;
grant delete on public.project_contributors to authenticated;
grant select, insert, update, delete on public.project_contributors to service_role;

-- 7. Public profile search for inviting co-authors by name, affiliation, or ORCID ID.
create or replace function public.search_researchers(
  search_text text,
  max_results integer default 10
)
returns table (
  id uuid,
  full_name text,
  affiliation text,
  orcid_id text,
  role public.user_role
)
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  cleaned text := left(btrim(coalesce(search_text, '')), 120);
  normalized_orcid text;
  escaped_like text;
  limit_size integer := least(20, greatest(1, coalesce(max_results, 10)));
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if char_length(cleaned) < 2 then
    return;
  end if;

  normalized_orcid := regexp_replace(cleaned, '^https?://orcid\.org/', '', 'i');
  escaped_like := replace(replace(replace(cleaned, '\', '\\'), '%', '\%'), '_', '\_');

  return query
  select
    users.id,
    users.full_name,
    users.affiliation,
    users.orcid_id,
    users.role
    from public.users as users
   where users.orcid_id = normalized_orcid
      or users.full_name ilike '%' || escaped_like || '%' escape '\'
      or coalesce(users.affiliation, '') ilike '%' || escaped_like || '%' escape '\'
   order by
     (users.orcid_id = normalized_orcid) desc nulls last,
     (users.orcid_id is not null) desc,
     users.full_name asc,
     users.id asc
   limit limit_size;
end;
$$;

comment on function public.search_researchers(text, integer) is
  'Search public Stoa profiles by name, affiliation, or ORCID ID when inviting co-authors. Emails and payout accounts are never exposed.';

revoke all on function public.search_researchers(text, integer) from public, anon, service_role;
grant execute on function public.search_researchers(text, integer) to authenticated;
