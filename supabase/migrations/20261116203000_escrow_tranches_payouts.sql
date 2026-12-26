-- supabase/migrations/20261116203000_escrow_tranches_payouts.sql
-- Phase 4 ledger for gifts, milestone releases, and test-mode bank transfers.
-- auto_expose_new_tables is off, so every Data API role is granted explicitly,
-- including service_role (a missing service_role grant previously hid new tables).

alter table public.donations
  add column amount_usdc_base bigint,
  add column project_share_base bigint,
  add column discipline_share_base bigint,
  add column treasury_share_base bigint,
  add column charge_usd numeric(12, 2),
  add column onramp_reference text unique;

alter table public.donations
  add constraint donations_base_nonnegative check (amount_usdc_base is null or amount_usdc_base >= 0),
  add constraint donations_charge_nonnegative check (charge_usd is null or charge_usd >= 0),
  add constraint donations_base_matches_usd check (
    amount_usdc_base is null or amount_usd * 1000000 = amount_usdc_base
  ),
  add constraint donations_split_exact check (
    amount_usdc_base is null
    or (
      project_share_base is not null
      and discipline_share_base is not null
      and treasury_share_base is not null
      and project_share_base + discipline_share_base + treasury_share_base = amount_usdc_base
    )
  );

create type public.tranche_status as enum ('locked', 'unlocked', 'paid', 'cascaded');
create type public.payout_status as enum ('pending', 'processing', 'paid', 'failed');

create table public.tranches (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  commit_hash text not null,
  amount_usdc_base bigint not null,
  amount_usd numeric(20, 6) generated always as ((amount_usdc_base)::numeric / 1000000) stored,
  nonce bigint not null,
  status public.tranche_status not null default 'locked',
  tx_hash text unique,
  created_at timestamptz not null default now(),
  unlocked_at timestamptz,
  constraint tranches_amount_positive check (amount_usdc_base > 0),
  constraint tranches_commit_hex check (commit_hash ~ '^[0-9a-f]{64}$'),
  constraint tranches_project_commit unique (project_id, commit_hash),
  constraint tranches_project_nonce unique (project_id, nonce)
);

create table public.payouts (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete restrict,
  tranche_id uuid references public.tranches (id) on delete restrict,
  researcher_id uuid not null references public.users (id) on delete restrict,
  amount_usdc_base bigint not null,
  amount_usd numeric(20, 6) generated always as ((amount_usdc_base)::numeric / 1000000) stored,
  status public.payout_status not null default 'pending',
  stripe_event_id text unique,
  stripe_payout_id text,
  test_mode boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint payouts_amount_positive check (amount_usdc_base > 0),
  constraint payouts_test_mode_only check (test_mode)
);

create table public.stripe_events (
  id text primary key,
  event_type text not null,
  received_at timestamptz not null default now(),
  constraint stripe_events_id_length check (char_length(id) between 3 and 200)
);

create index tranches_project_id_idx on public.tranches (project_id, created_at desc);
create index payouts_researcher_id_idx on public.payouts (researcher_id, created_at desc);
create index payouts_project_id_idx on public.payouts (project_id);

create or replace function public.enforce_donation_split()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.amount_usdc_base is null then
    return new;
  end if;
  if new.amount_usdc_base < 0 then
    raise exception 'gift amount cannot be negative';
  end if;
  new.project_share_base := (new.amount_usdc_base * 9000) / 10000;
  new.discipline_share_base := (new.amount_usdc_base * 500) / 10000;
  new.treasury_share_base := new.amount_usdc_base - new.project_share_base - new.discipline_share_base;
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    new.donor_id := auth.uid();
    new.status := 'pending';
    new.tx_hash := null;
  end if;
  return new;
end;
$$;

create trigger donations_enforce_split
  before insert or update of amount_usdc_base on public.donations
  for each row execute function public.enforce_donation_split();

create or replace function public.guard_donation_status()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status is not distinct from old.status then
    return new;
  end if;
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    raise exception 'donation status is updated by Stoa';
  end if;
  if not (
    (old.status = 'pending' and new.status in ('escrowed', 'refunded'))
    or (old.status = 'escrowed' and new.status in ('cascaded', 'refunded'))
  ) then
    raise exception 'invalid donation status change';
  end if;
  return new;
end;
$$;

create trigger donations_guard_status
  before update of status on public.donations
  for each row execute function public.guard_donation_status();

create or replace function public.sync_project_escrow()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status is distinct from 'escrowed'
     and new.status = 'escrowed'
     and new.project_share_base is not null then
    update public.projects
       set escrow_balance_usdc = escrow_balance_usdc + (new.project_share_base::numeric / 1000000)
     where id = new.project_id;
  end if;
  return new;
end;
$$;

create trigger donations_sync_escrow
  after update of status on public.donations
  for each row execute function public.sync_project_escrow();

create or replace function public.mark_donation_escrowed(donation_id uuid, chain_tx text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    raise exception 'not allowed';
  end if;
  update public.donations
     set status = 'escrowed',
         tx_hash = chain_tx
   where id = donation_id
     and status = 'pending';
end;
$$;

create or replace function public.record_milestone_release(
  target_project uuid,
  target_commit text,
  amount_base bigint,
  release_nonce bigint,
  release_tx text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing_id uuid;
  owner uuid;
  tranche_id uuid;
  payout_id uuid;
begin
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    raise exception 'not allowed';
  end if;
  if amount_base is null or amount_base <= 0 then
    raise exception 'release amount must be positive';
  end if;
  if target_commit is null or target_commit !~ '^[0-9a-f]{64}$' then
    raise exception 'milestone attestation must be 64 hex characters';
  end if;

  select id into existing_id
    from public.tranches
   where project_id = target_project
     and commit_hash = target_commit;
  if existing_id is not null then
    return existing_id;
  end if;

  select owner_id into owner from public.projects where id = target_project;
  if owner is null then
    raise exception 'project not found';
  end if;

  insert into public.tranches (project_id, commit_hash, amount_usdc_base, nonce, status, tx_hash, unlocked_at)
  values (target_project, target_commit, amount_base, release_nonce, 'unlocked', release_tx, now())
  returning id into tranche_id;

  update public.projects
     set escrow_balance_usdc = escrow_balance_usdc - (amount_base::numeric / 1000000)
   where id = target_project;

  insert into public.payouts (project_id, tranche_id, researcher_id, amount_usdc_base, status, test_mode)
  values (target_project, tranche_id, owner, amount_base, 'pending', true)
  returning id into payout_id;

  return tranche_id;
end;
$$;

create or replace function public.apply_test_payout_event(
  p_event_id text,
  p_event_type text,
  p_payout_id uuid,
  p_stripe_payout_id text,
  p_next_status text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  inserted_count integer;
  current_status public.payout_status;
  desired public.payout_status;
  linked_tranche uuid;
begin
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    raise exception 'not allowed';
  end if;
  if p_event_id is null or char_length(p_event_id) < 3 or char_length(p_event_id) > 200 then
    raise exception 'invalid event';
  end if;

  insert into public.stripe_events (id, event_type)
  values (p_event_id, coalesce(p_event_type, 'unknown'))
  on conflict (id) do nothing;
  get diagnostics inserted_count = row_count;
  if inserted_count = 0 then
    return 'duplicate';
  end if;

  if p_next_status is null or p_next_status = '' or p_payout_id is null then
    return 'ignored';
  end if;
  if p_next_status not in ('paid', 'failed') then
    return 'ignored';
  end if;
  desired := p_next_status::public.payout_status;

  select payouts.status, payouts.tranche_id
    into current_status, linked_tranche
    from public.payouts
   where payouts.id = p_payout_id
     and payouts.test_mode = true;
  if not found then
    delete from public.stripe_events where stripe_events.id = p_event_id;
    return 'missing';
  end if;

  if current_status in ('paid', 'failed') then
    return 'ignored';
  end if;
  if current_status not in ('pending', 'processing') then
    return 'ignored';
  end if;

  update public.payouts
     set status = desired,
         stripe_payout_id = coalesce(p_stripe_payout_id, payouts.stripe_payout_id),
         stripe_event_id = p_event_id,
         updated_at = now()
   where payouts.id = p_payout_id
     and payouts.test_mode = true;

  if desired = 'paid' and linked_tranche is not null then
    update public.tranches
       set status = 'paid'
     where tranches.id = linked_tranche
       and tranches.status = 'unlocked';
  end if;

  return 'applied';
end;
$$;

alter table public.tranches enable row level security;
alter table public.payouts enable row level security;
alter table public.stripe_events enable row level security;

create policy tranches_select_visible
  on public.tranches
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = tranches.project_id
         and (projects.status <> 'draft' or projects.owner_id = auth.uid())
    )
  );

create policy payouts_select_lead
  on public.payouts
  for select
  to authenticated
  using (researcher_id = auth.uid());

revoke all on public.tranches from public, anon, authenticated;
revoke all on public.payouts from public, anon, authenticated;
revoke all on public.stripe_events from public, anon, authenticated;

grant select (id, project_id, amount_usd, status, created_at, unlocked_at)
  on public.tranches to anon, authenticated;
grant select (id, project_id, tranche_id, amount_usd, status, created_at, updated_at)
  on public.payouts to authenticated;

grant select, insert, update on public.donations to service_role;
grant select, insert, update on public.tranches to service_role;
grant select, insert, update on public.payouts to service_role;
grant select, insert, delete on public.stripe_events to service_role;
grant select, update on public.projects to service_role;
grant select on public.users to service_role;
grant select, insert, update on public.commits to service_role;

revoke all on function public.enforce_donation_split() from public, anon, authenticated;
revoke all on function public.guard_donation_status() from public, anon, authenticated;
revoke all on function public.sync_project_escrow() from public, anon, authenticated;
revoke all on function public.mark_donation_escrowed(uuid, text) from public, anon, authenticated;
revoke all on function public.record_milestone_release(uuid, text, bigint, bigint, text) from public, anon, authenticated;
revoke all on function public.apply_test_payout_event(text, text, uuid, text, text) from public, anon, authenticated;

grant execute on function public.mark_donation_escrowed(uuid, text) to service_role;
grant execute on function public.record_milestone_release(uuid, text, bigint, bigint, text) to service_role;
grant execute on function public.apply_test_payout_event(text, text, uuid, text, text) to service_role;
