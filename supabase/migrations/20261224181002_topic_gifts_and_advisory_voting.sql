-- supabase/migrations/20261224181002_topic_gifts_and_advisory_voting.sql
-- Direct topic / field grant pool gifts (95% field pool, 5% Stoa operations),
-- live field-pool summary and opt-in supporter RPCs, and 501(c)(3)-safe
-- non-binding advisory priority voting per field per annual cycle.

-- 1. Direct topic / discipline grant pool gifts.
create table public.field_pool_gifts (
  id uuid primary key default gen_random_uuid(),
  field_id uuid not null references public.taxonomy_nodes (id) on delete restrict,
  subfield_id uuid references public.taxonomy_nodes (id) on delete restrict,
  donor_id uuid references public.users (id) on delete set null,
  amount_usd numeric(12, 2) not null,
  amount_usdc_base bigint not null,
  pool_share_base bigint not null,
  treasury_share_base bigint not null,
  fee_covered_by_donor boolean not null default false,
  show_name boolean not null default false,
  charge_usd numeric(12, 2),
  onramp_reference text unique,
  tx_hash text unique,
  status public.donation_status not null default 'pending',
  created_at timestamptz not null default now(),
  constraint field_pool_gifts_amount_positive check (amount_usd > 0),
  constraint field_pool_gifts_base_positive check (amount_usdc_base > 0),
  constraint field_pool_gifts_base_matches_usd check (amount_usd * 1000000 = amount_usdc_base),
  constraint field_pool_gifts_split_exact check (
    pool_share_base >= 0
    and treasury_share_base >= 0
    and pool_share_base + treasury_share_base = amount_usdc_base
  ),
  constraint field_pool_gifts_charge_nonnegative check (charge_usd is null or charge_usd >= 0)
);

create index field_pool_gifts_field_status_idx
  on public.field_pool_gifts using btree (field_id, status);
create index field_pool_gifts_subfield_id_idx
  on public.field_pool_gifts using btree (subfield_id);
create index field_pool_gifts_donor_created_idx
  on public.field_pool_gifts using btree (donor_id, created_at desc);

comment on table public.field_pool_gifts is
  'Direct gifts to a Stoa field or subfield grant pool. Split is 95% to the field pool and 5% (plus integer dust) to Stoa operations. Public name attribution defaults to false.';

create or replace function public.enforce_field_pool_gift_split()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
  field_level public.taxonomy_level;
  child_level public.taxonomy_level;
  child_parent uuid;
  grandparent_id uuid;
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

  select nodes.level
    into field_level
    from public.taxonomy_nodes as nodes
   where nodes.id = new.field_id;

  if field_level is distinct from 'field'::public.taxonomy_level then
    raise exception 'field pool gift must target a taxonomy field';
  end if;

  if new.subfield_id is not null then
    select nodes.level, nodes.parent_id
      into child_level, child_parent
      from public.taxonomy_nodes as nodes
     where nodes.id = new.subfield_id;

    if child_level = 'subfield'::public.taxonomy_level then
      if child_parent is distinct from new.field_id then
        raise exception 'subfield does not belong to the chosen field';
      end if;
    elsif child_level = 'topic'::public.taxonomy_level then
      select parent.parent_id
        into grandparent_id
        from public.taxonomy_nodes as parent
       where parent.id = child_parent
         and parent.level = 'subfield'::public.taxonomy_level;
      if grandparent_id is distinct from new.field_id then
        raise exception 'topic does not belong to the chosen field';
      end if;
    else
      raise exception 'topic focus must be a subfield or topic under the chosen field';
    end if;
  end if;

  if new.amount_usdc_base is null or new.amount_usdc_base <= 0 then
    raise exception 'gift amount must be positive';
  end if;

  new.pool_share_base := (new.amount_usdc_base * 9500) / 10000;
  new.treasury_share_base := new.amount_usdc_base - new.pool_share_base;

  if not privileged then
    new.donor_id := auth.uid();
    new.status := 'pending'::public.donation_status;
    new.tx_hash := null;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_field_pool_gift_split() from public, anon, authenticated;

create trigger field_pool_gifts_enforce_split
  before insert or update of amount_usdc_base, field_id, subfield_id on public.field_pool_gifts
  for each row execute function public.enforce_field_pool_gift_split();

create or replace function public.guard_field_pool_gift_status()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
begin
  if new.status is not distinct from old.status then
    return new;
  end if;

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
    raise exception 'gift status is updated by Stoa';
  end if;

  if not (
    (old.status = 'pending'::public.donation_status and new.status in ('escrowed'::public.donation_status, 'refunded'::public.donation_status))
    or (old.status = 'escrowed'::public.donation_status and new.status in ('cascaded'::public.donation_status, 'refunded'::public.donation_status))
  ) then
    raise exception 'invalid gift status change';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_field_pool_gift_status() from public, anon, authenticated;

create trigger field_pool_gifts_guard_status
  before update of status on public.field_pool_gifts
  for each row execute function public.guard_field_pool_gift_status();

create or replace function public.guard_field_pool_gift_attribution()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
  service_caller boolean;
begin
  if invoker is null or invoker in ('', 'none') then
    invoker := session_user;
  end if;

  privileged := invoker in ('postgres', 'supabase_admin')
    or exists (
      select 1
        from pg_catalog.pg_roles
       where rolname = invoker
         and (rolsuper or rolbypassrls)
    );

  service_caller :=
    (privileged or invoker = 'service_role')
    and coalesce(auth.role(), '') = 'service_role';

  if service_caller then
    return new;
  end if;

  if not (
    (auth.uid() is not null and old.donor_id is not null and auth.uid() = old.donor_id)
    or (old.donor_id is null and privileged)
  ) then
    raise exception 'only the donor can change attribution';
  end if;

  new.id := old.id;
  new.field_id := old.field_id;
  new.subfield_id := old.subfield_id;
  new.donor_id := old.donor_id;
  new.amount_usd := old.amount_usd;
  new.amount_usdc_base := old.amount_usdc_base;
  new.pool_share_base := old.pool_share_base;
  new.treasury_share_base := old.treasury_share_base;
  new.fee_covered_by_donor := old.fee_covered_by_donor;
  new.charge_usd := old.charge_usd;
  new.onramp_reference := old.onramp_reference;
  new.tx_hash := old.tx_hash;
  new.status := old.status;
  new.created_at := old.created_at;
  return new;
end;
$$;

revoke all on function public.guard_field_pool_gift_attribution() from public, anon, authenticated;

create trigger field_pool_gifts_guard_attribution
  before update on public.field_pool_gifts
  for each row execute function public.guard_field_pool_gift_attribution();

create or replace function public.mark_field_pool_gift_escrowed(gift_id uuid, chain_tx text)
returns void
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
    raise exception 'not allowed';
  end if;

  update public.field_pool_gifts
     set status = 'escrowed'::public.donation_status,
         tx_hash = chain_tx
   where id = gift_id
     and status = 'pending'::public.donation_status;
end;
$$;

revoke all on function public.mark_field_pool_gift_escrowed(uuid, text) from public, anon, authenticated;
grant execute on function public.mark_field_pool_gift_escrowed(uuid, text) to service_role;

alter table public.field_pool_gifts enable row level security;
alter table public.field_pool_gifts force row level security;

revoke all on public.field_pool_gifts from public, anon, authenticated, service_role;

create policy field_pool_gifts_select_own
  on public.field_pool_gifts
  for select
  to authenticated
  using (donor_id = (select auth.uid()));

create policy field_pool_gifts_update_own_name
  on public.field_pool_gifts
  for update
  to authenticated
  using (donor_id = (select auth.uid()))
  with check (donor_id = (select auth.uid()));

grant select (
  id,
  field_id,
  subfield_id,
  donor_id,
  amount_usd,
  pool_share_base,
  treasury_share_base,
  fee_covered_by_donor,
  show_name,
  charge_usd,
  status,
  created_at
) on public.field_pool_gifts to authenticated;
grant update (show_name) on public.field_pool_gifts to authenticated;
grant select, insert, update on public.field_pool_gifts to service_role;
grant select on public.taxonomy_nodes to service_role;

-- 2. Live field grant pool balance and public supporter readers (never cached in IndexedDB).
create or replace function public.field_pool_summary(target_field_slug text default null)
returns table (
  field_id uuid,
  field_slug text,
  from_project_splits_usd numeric,
  from_direct_gifts_usd numeric,
  total_pool_usd numeric,
  active_project_count bigint,
  open_foundation_count bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  with project_splits as (
    select
      projects.field_id,
      coalesce(sum(donations.discipline_share_base), 0)::numeric / 1000000 as splits_usd
      from public.donations as donations
      join public.projects as projects
        on projects.id = donations.project_id
     where donations.status in ('escrowed'::public.donation_status, 'cascaded'::public.donation_status)
       and donations.discipline_share_base is not null
       and projects.status <> 'draft'::public.project_status
     group by projects.field_id
  ),
  direct_gifts as (
    select
      gifts.field_id,
      coalesce(sum(gifts.pool_share_base), 0)::numeric / 1000000 as gifts_usd
      from public.field_pool_gifts as gifts
     where gifts.status in ('escrowed'::public.donation_status, 'cascaded'::public.donation_status)
     group by gifts.field_id
  ),
  project_counts as (
    select
      projects.field_id,
      count(*) filter (where projects.status = 'active'::public.project_status) as active_count,
      count(*) filter (where projects.status = 'open_foundation'::public.project_status) as open_count
      from public.projects as projects
     where projects.status in ('active'::public.project_status, 'open_foundation'::public.project_status)
       and projects.published_at is not null
       and not projects.all_artifacts_taken_down
     group by projects.field_id
  )
  select
    fields.id as field_id,
    fields.slug as field_slug,
    coalesce(project_splits.splits_usd, 0::numeric) as from_project_splits_usd,
    coalesce(direct_gifts.gifts_usd, 0::numeric) as from_direct_gifts_usd,
    coalesce(project_splits.splits_usd, 0::numeric) + coalesce(direct_gifts.gifts_usd, 0::numeric) as total_pool_usd,
    coalesce(project_counts.active_count, 0::bigint) as active_project_count,
    coalesce(project_counts.open_count, 0::bigint) as open_foundation_count
    from public.taxonomy_nodes as fields
    left join project_splits on project_splits.field_id = fields.id
    left join direct_gifts on direct_gifts.field_id = fields.id
    left join project_counts on project_counts.field_id = fields.id
   where fields.level = 'field'::public.taxonomy_level
     and (target_field_slug is null or fields.slug = target_field_slug)
   order by
     (coalesce(project_splits.splits_usd, 0::numeric) + coalesce(direct_gifts.gifts_usd, 0::numeric)) desc,
     (coalesce(project_counts.active_count, 0::bigint) + coalesce(project_counts.open_count, 0::bigint)) desc,
     fields.sort_order asc,
     fields.slug asc;
$$;

comment on function public.field_pool_summary(text) is
  'Live discipline grant pool totals combining the 5% project donation split and 95% direct topic gifts. Returns aggregate figures only; never cache in IndexedDB.';

revoke all on function public.field_pool_summary(text) from public;
grant execute on function public.field_pool_summary(text) to anon, authenticated;

create or replace function public.field_pool_public_donors(
  target_field_id uuid,
  max_rows integer default 50
)
returns table (
  donor_name text,
  subfield_slug text,
  amount_usd numeric,
  gifted_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    users.full_name as donor_name,
    subfields.slug as subfield_slug,
    gifts.amount_usd,
    gifts.created_at as gifted_at
    from public.field_pool_gifts as gifts
    join public.users as users
      on users.id = gifts.donor_id
    left join public.taxonomy_nodes as subfields
      on subfields.id = gifts.subfield_id
   where gifts.field_id = target_field_id
     and gifts.show_name
     and gifts.donor_id is not null
     and gifts.status in ('escrowed'::public.donation_status, 'cascaded'::public.donation_status)
   order by gifts.created_at desc
   limit least(100, greatest(1, coalesce(max_rows, 50)));
$$;

comment on function public.field_pool_public_donors(uuid, integer) is
  'Public opted-in supporter list for direct field grant pool gifts. User ids and payment identifiers are never returned.';

revoke all on function public.field_pool_public_donors(uuid, integer) from public;
grant execute on function public.field_pool_public_donors(uuid, integer) to anon, authenticated;

-- 3. Advisory field-pool voting cycles and private-voter signals (501(c)(3) non-binding).
create type public.pool_cycle_status as enum ('open', 'closed', 'distributed');

create table public.field_pool_cycles (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  title text not null,
  status public.pool_cycle_status not null default 'open',
  opens_at timestamptz not null default now(),
  closes_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint field_pool_cycles_slug_format check (
    slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 80
  ),
  constraint field_pool_cycles_title_length check (char_length(title) between 1 and 160),
  constraint field_pool_cycles_window check (closes_at > opens_at)
);

comment on table public.field_pool_cycles is
  'Annual advisory priority voting cycles for discipline grant pools. Votes provide non-binding community input to Stoa grant review.';

insert into public.field_pool_cycles (slug, title, status, opens_at, closes_at)
values (
  '2027-annual',
  '2027 Annual Field Grant Advisory Cycle',
  'open',
  '2026-12-01T00:00:00Z',
  '2028-01-01T00:00:00Z'
);

alter table public.field_pool_cycles enable row level security;
alter table public.field_pool_cycles force row level security;

revoke all on public.field_pool_cycles from public, anon, authenticated, service_role;

create policy field_pool_cycles_select
  on public.field_pool_cycles
  for select
  to anon, authenticated
  using (true);

grant select on public.field_pool_cycles to anon, authenticated;
grant select, insert, update, delete on public.field_pool_cycles to service_role;

create table public.field_pool_votes (
  id uuid primary key default gen_random_uuid(),
  cycle_id uuid not null references public.field_pool_cycles (id) on delete restrict,
  field_id uuid not null references public.taxonomy_nodes (id) on delete restrict,
  project_id uuid not null references public.projects (id) on delete cascade,
  voter_id uuid not null references public.users (id) on delete cascade,
  rationale text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint field_pool_votes_one_per_field unique (cycle_id, field_id, voter_id),
  constraint field_pool_votes_rationale_length check (char_length(rationale) <= 500)
);

create index field_pool_votes_cycle_field_project_idx
  on public.field_pool_votes using btree (cycle_id, field_id, project_id);
create index field_pool_votes_field_id_idx
  on public.field_pool_votes using btree (field_id);
create index field_pool_votes_project_id_idx
  on public.field_pool_votes using btree (project_id);
create index field_pool_votes_voter_id_idx
  on public.field_pool_votes using btree (voter_id);

comment on table public.field_pool_votes is
  'Private non-binding advisory priority signals (one person, one signal per field per open cycle). Individual votes stay visible only to the voter; public totals come from field_pool_standings.';

create or replace function public.guard_field_pool_vote()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  cycle_row public.field_pool_cycles;
  project_row public.projects;
  is_coauthor boolean;
begin
  if caller_id is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if tg_op = 'UPDATE' then
    if new.cycle_id is distinct from old.cycle_id
       or new.field_id is distinct from old.field_id
       or new.voter_id is distinct from old.voter_id then
      raise exception 'vote cycle, field, and voter cannot be reassigned';
    end if;
    new.created_at := old.created_at;
    new.updated_at := now();
  else
    new.voter_id := caller_id;
    new.updated_at := now();
  end if;

  new.rationale := btrim(coalesce(new.rationale, ''));

  select *
    into cycle_row
    from public.field_pool_cycles as cycles
   where cycles.id = new.cycle_id;

  if not found then
    raise exception 'voting cycle not found';
  end if;

  if cycle_row.status is distinct from 'open'::public.pool_cycle_status
     or now() < cycle_row.opens_at
     or now() >= cycle_row.closes_at then
    raise exception 'this advisory voting cycle is closed';
  end if;

  select *
    into project_row
    from public.projects as projects
   where projects.id = new.project_id;

  if not found then
    raise exception 'project not found';
  end if;

  if project_row.field_id is distinct from new.field_id then
    raise exception 'project does not belong to this field pool';
  end if;

  if project_row.status not in ('active'::public.project_status, 'open_foundation'::public.project_status)
     or project_row.published_at is null
     or project_row.all_artifacts_taken_down then
    raise exception 'project is not eligible for advisory field-pool voting';
  end if;

  if project_row.owner_id = caller_id then
    raise exception 'project leads cannot vote for their own project';
  end if;

  select exists (
    select 1
      from public.project_contributors as contributors
     where contributors.project_id = new.project_id
       and contributors.user_id = caller_id
       and contributors.status = 'accepted'::public.contributor_status
  ) into is_coauthor;

  if is_coauthor then
    raise exception 'co-authors cannot vote for their own project';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_field_pool_vote() from public, anon, authenticated;

create trigger field_pool_votes_guard
  before insert or update on public.field_pool_votes
  for each row execute function public.guard_field_pool_vote();

create or replace function public.guard_field_pool_vote_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
  cycle_row public.field_pool_cycles;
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
    return old;
  end if;

  select *
    into cycle_row
    from public.field_pool_cycles as cycles
   where cycles.id = old.cycle_id;

  if not found
     or cycle_row.status is distinct from 'open'::public.pool_cycle_status
     or now() >= cycle_row.closes_at then
    raise exception 'votes cannot be withdrawn after the advisory cycle closes';
  end if;

  return old;
end;
$$;

revoke all on function public.guard_field_pool_vote_delete() from public, anon, authenticated;

create trigger field_pool_votes_guard_delete
  before delete on public.field_pool_votes
  for each row execute function public.guard_field_pool_vote_delete();

alter table public.field_pool_votes enable row level security;
alter table public.field_pool_votes force row level security;

revoke all on public.field_pool_votes from public, anon, authenticated, service_role;

create policy field_pool_votes_select_own
  on public.field_pool_votes
  for select
  to authenticated
  using (voter_id = (select auth.uid()));

create policy field_pool_votes_insert_own
  on public.field_pool_votes
  for insert
  to authenticated
  with check (voter_id = (select auth.uid()));

create policy field_pool_votes_update_own
  on public.field_pool_votes
  for update
  to authenticated
  using (voter_id = (select auth.uid()))
  with check (voter_id = (select auth.uid()));

create policy field_pool_votes_delete_own
  on public.field_pool_votes
  for delete
  to authenticated
  using (voter_id = (select auth.uid()));

grant select (
  id,
  cycle_id,
  field_id,
  project_id,
  voter_id,
  rationale,
  created_at,
  updated_at
) on public.field_pool_votes to authenticated;
grant insert (cycle_id, field_id, project_id, rationale) on public.field_pool_votes to authenticated;
grant update (project_id, rationale) on public.field_pool_votes to authenticated;
grant delete on public.field_pool_votes to authenticated;
grant select, insert, update, delete on public.field_pool_votes to service_role;

-- Public aggregate advisory standings (never returns voter_id or rationale).
create or replace function public.field_pool_standings(
  target_cycle_id uuid,
  target_field_id uuid
)
returns table (
  project_id uuid,
  project_title text,
  project_status public.project_status,
  owner_name text,
  advisory_vote_count bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  with vote_totals as (
    select
      votes.project_id,
      count(*)::bigint as vote_count
      from public.field_pool_votes as votes
     where votes.cycle_id = target_cycle_id
       and votes.field_id = target_field_id
     group by votes.project_id
  )
  select
    projects.id as project_id,
    projects.title as project_title,
    projects.status as project_status,
    coalesce(owners.full_name, '') as owner_name,
    coalesce(vote_totals.vote_count, 0::bigint) as advisory_vote_count
    from public.projects as projects
    left join public.users as owners
      on owners.id = projects.owner_id
    left join vote_totals
      on vote_totals.project_id = projects.id
   where projects.field_id = target_field_id
     and projects.status in ('active'::public.project_status, 'open_foundation'::public.project_status)
     and projects.published_at is not null
     and not projects.all_artifacts_taken_down
   order by
     coalesce(vote_totals.vote_count, 0::bigint) desc,
     projects.created_at desc,
     projects.id desc;
$$;

comment on function public.field_pool_standings(uuid, uuid) is
  'Public non-binding advisory standings for eligible projects in a field grant pool cycle. Individual voters and rationales are never returned.';

revoke all on function public.field_pool_standings(uuid, uuid) from public;
grant execute on function public.field_pool_standings(uuid, uuid) to anon, authenticated;
