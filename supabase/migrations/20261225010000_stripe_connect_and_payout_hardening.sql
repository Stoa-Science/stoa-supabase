-- supabase/migrations/20261225010000_stripe_connect_and_payout_hardening.sql
-- 1. Grant service_role column-scoped update on public.users.stripe_connect_account_id
--    and provide an atomic, ORCID-verified researcher RPC to save a Stripe Connect Express
--    account id once without overwriting an existing connected account.
-- 2. Harden public.apply_test_payout_event with dual invoker/role guards, FOR UPDATE
--    row locking on public.payouts, conditional status transitions, and row_count checks
--    before advancing the linked tranche.

grant update (stripe_connect_account_id) on public.users to service_role;

create or replace function public.save_researcher_connect_account(
  p_user_id uuid,
  p_account_id text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
  existing_role public.user_role;
  existing_orcid text;
  existing_account text;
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
    raise exception 'not allowed'
      using errcode = '42501';
  end if;

  if p_user_id is null then
    raise exception 'invalid user';
  end if;
  if p_account_id is null or p_account_id !~ '^acct_[A-Za-z0-9]{4,100}$' then
    raise exception 'invalid connect account id';
  end if;

  select users.role, users.orcid_id, users.stripe_connect_account_id
    into existing_role, existing_orcid, existing_account
    from public.users as users
   where users.id = p_user_id
     for update;

  if not found then
    raise exception 'user not found';
  end if;

  if existing_role not in (
    'researcher'::public.user_role,
    'moderator'::public.user_role,
    'admin'::public.user_role
  ) or nullif(btrim(existing_orcid), '') is null then
    raise exception 'ORCID verification is required for bank payouts'
      using errcode = '42501';
  end if;

  if existing_account is not null then
    return existing_account;
  end if;

  update public.users
     set stripe_connect_account_id = p_account_id
   where id = p_user_id
     and stripe_connect_account_id is null;

  select users.stripe_connect_account_id
    into existing_account
    from public.users as users
   where users.id = p_user_id;

  return existing_account;
end;
$$;

comment on function public.save_researcher_connect_account(uuid, text) is
  'Atomically stores a Stripe Connect Express account id for an ORCID-verified researcher without overwriting an existing connected account.';

revoke all on function public.save_researcher_connect_account(uuid, text)
  from public, anon, authenticated;
grant execute on function public.save_researcher_connect_account(uuid, text)
  to service_role;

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
  invoker text := current_setting('role', true);
  privileged boolean;
  inserted_count integer;
  updated_count integer;
  current_status public.payout_status;
  desired public.payout_status;
  linked_tranche uuid;
  clean_event_type text;
  clean_stripe_payout_id text;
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
    raise exception 'not allowed'
      using errcode = '42501';
  end if;

  if p_event_id is null or char_length(p_event_id) < 3 or char_length(p_event_id) > 200 then
    raise exception 'invalid event';
  end if;

  clean_event_type := coalesce(nullif(left(btrim(coalesce(p_event_type, '')), 120), ''), 'unknown');
  clean_stripe_payout_id := nullif(left(btrim(coalesce(p_stripe_payout_id, '')), 200), '');

  insert into public.stripe_events (id, event_type)
  values (p_event_id, clean_event_type)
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
     and payouts.test_mode = true
     for update;
  if not found then
    delete from public.stripe_events where stripe_events.id = p_event_id;
    return 'missing';
  end if;

  if current_status not in ('pending'::public.payout_status, 'processing'::public.payout_status) then
    return 'ignored';
  end if;

  update public.payouts
     set status = desired,
         stripe_payout_id = coalesce(clean_stripe_payout_id, payouts.stripe_payout_id),
         stripe_event_id = p_event_id,
         updated_at = now()
   where payouts.id = p_payout_id
     and payouts.test_mode = true
     and payouts.status in ('pending'::public.payout_status, 'processing'::public.payout_status);
  get diagnostics updated_count = row_count;
  if updated_count = 0 then
    return 'ignored';
  end if;

  if desired = 'paid'::public.payout_status and linked_tranche is not null then
    update public.tranches
       set status = 'paid'::public.tranche_status
     where tranches.id = linked_tranche
       and tranches.status = 'unlocked'::public.tranche_status;
  end if;

  return 'applied';
end;
$$;

revoke all on function public.apply_test_payout_event(text, text, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.apply_test_payout_event(text, text, uuid, text, text)
  to service_role;
