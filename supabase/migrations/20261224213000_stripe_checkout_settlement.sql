-- supabase/migrations/20261224213000_stripe_checkout_settlement.sql
-- Idempotent test-mode Stripe Checkout settlement for direct field grant pool
-- gifts (`field_pool_gifts`) and project gifts (`donations`).
--
-- Semantics:
--   - `checkout.session.completed` (paid) and `async_payment_succeeded` -> 'escrowed'
--   - `checkout.session.expired` and `async_payment_failed` -> 'refunded'
--     (closed unpaid checkout; excluded from escrow and field pool totals)
-- Only `pending` rows transition. Once a row is `escrowed`, late failure or
-- expiry events are ignored. Target table resolution derives from the unique
-- `onramp_reference` row (with `FOR UPDATE` row locking) rather than trusting
-- caller-supplied metadata alone.

create or replace function public.apply_test_checkout_event(
  p_event_id text,
  p_event_type text,
  p_onramp_reference text,
  p_gift_kind text,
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
  desired public.donation_status;
  pool_gift_id uuid;
  pool_status public.donation_status;
  project_gift_id uuid;
  project_status public.donation_status;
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

  if p_event_id is null or char_length(p_event_id) < 3 or char_length(p_event_id) > 200 then
    raise exception 'invalid event';
  end if;

  insert into public.stripe_events (id, event_type)
  values (p_event_id, coalesce(nullif(p_event_type, ''), 'unknown'))
  on conflict (id) do nothing;
  get diagnostics inserted_count = row_count;
  if inserted_count = 0 then
    return 'duplicate';
  end if;

  if p_next_status is null or p_next_status = ''
     or p_onramp_reference is null or p_onramp_reference = '' then
    return 'ignored';
  end if;

  if p_next_status not in ('escrowed', 'refunded') then
    return 'ignored';
  end if;

  if p_onramp_reference !~ '^cs_test_[A-Za-z0-9_]{8,200}$' then
    return 'ignored';
  end if;

  if p_gift_kind is not null and p_gift_kind <> ''
     and p_gift_kind not in ('field_pool', 'project') then
    return 'ignored';
  end if;

  desired := p_next_status::public.donation_status;

  select gifts.id, gifts.status
    into pool_gift_id, pool_status
    from public.field_pool_gifts as gifts
   where gifts.onramp_reference = p_onramp_reference
     for update;

  select donations.id, donations.status
    into project_gift_id, project_status
    from public.donations as donations
   where donations.onramp_reference = p_onramp_reference
     for update;

  if pool_gift_id is not null and project_gift_id is not null then
    return 'ignored';
  end if;

  if pool_gift_id is null and project_gift_id is null then
    delete from public.stripe_events where stripe_events.id = p_event_id;
    return 'missing';
  end if;

  if pool_gift_id is not null then
    if p_gift_kind = 'project' then
      return 'ignored';
    end if;
    if pool_status is distinct from 'pending'::public.donation_status then
      return 'ignored';
    end if;

    update public.field_pool_gifts
       set status = desired
     where id = pool_gift_id
       and status = 'pending'::public.donation_status;
    get diagnostics updated_count = row_count;
    if updated_count = 0 then
      return 'ignored';
    end if;
    return 'applied';
  end if;

  if p_gift_kind = 'field_pool' then
    return 'ignored';
  end if;
  if project_status is distinct from 'pending'::public.donation_status then
    return 'ignored';
  end if;

  update public.donations
     set status = desired
   where id = project_gift_id
     and status = 'pending'::public.donation_status;
  get diagnostics updated_count = row_count;
  if updated_count = 0 then
    return 'ignored';
  end if;

  return 'applied';
end;
$$;

comment on function public.apply_test_checkout_event(text, text, text, text, text) is
  'Idempotently settles a pending test-mode Stripe Checkout gift in field_pool_gifts or donations by onramp_reference, recording event ids in stripe_events.';

revoke all on function public.apply_test_checkout_event(text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.apply_test_checkout_event(text, text, text, text, text)
  to service_role;
