-- supabase/tests/checkout_event.test.sql
-- Idempotent Stripe Checkout settlement for field_pool_gifts and donations:
-- role access enforcement, live balance updates, expiry closure, deduplication,
-- metadata mismatch protection, missing-row retryability, and late-event guards.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

select no_plan();

\ir fixtures/rls_fixture.inc

-- 1. Unauthorized roles cannot invoke apply_test_checkout_event.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select throws_ok(
  $$select public.apply_test_checkout_event(
      'evt_anon_checkout',
      'checkout.session.completed',
      'cs_test_pool_gift_0001',
      'field_pool',
      'escrowed'
    )$$,
  '42501',
  NULL::text,
  'anonymous callers cannot execute apply_test_checkout_event'
);

reset role;
select set_config('request.jwt.claim.sub', 'c3333333-3333-4333-8333-333333333333', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"c3333333-3333-4333-8333-333333333333","role":"authenticated"}',
  true
);
set local role authenticated;

select throws_ok(
  $$select public.apply_test_checkout_event(
      'evt_auth_checkout',
      'checkout.session.completed',
      'cs_test_pool_gift_0001',
      'field_pool',
      'escrowed'
    )$$,
  '42501',
  NULL::text,
  'authenticated callers cannot execute apply_test_checkout_event'
);

-- 2. Seed pending field_pool_gifts and pending donations as service_role.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

insert into public.field_pool_gifts (
  id, field_id, subfield_id, donor_id, amount_usd, amount_usdc_base,
  pool_share_base, treasury_share_base, show_name, onramp_reference, status
) values
  (
    'ad111111-1111-4111-8111-111111111111',
    (select id from public.taxonomy_nodes where slug = 'environmental-science'),
    (select id from public.taxonomy_nodes where slug = 'ecology'),
    'c3333333-3333-4333-8333-333333333333',
    20.00, 20000000, 19000000, 1000000, true, 'cs_test_pool_gift_0001', 'pending'
  ),
  (
    'ad222222-2222-4222-8222-222222222222',
    (select id from public.taxonomy_nodes where slug = 'environmental-science'),
    null,
    'c3333333-3333-4333-8333-333333333333',
    15.00, 15000000, 14250000, 750000, false, 'cs_test_pool_expired_0002', 'pending'
  );

insert into public.donations (
  id, project_id, donor_id, amount_usd, amount_usdc_base,
  project_share_base, discipline_share_base, treasury_share_base,
  show_name, onramp_reference, status
) values (
  'ad333333-3333-4333-8333-333333333333',
  'e5555555-5555-4555-8555-555555555555',
  'c3333333-3333-4333-8333-333333333333',
  10.00, 10000000, 9000000, 500000, 500000,
  false, 'cs_test_project_gift_0003', 'pending'
);

-- 3. Missing row returns 'missing' and does not leave a stale stripe_events row.
select is(
  public.apply_test_checkout_event(
    'evt_missing_first',
    'checkout.session.completed',
    'cs_test_not_inserted_yet_0009',
    'field_pool',
    'escrowed'
  ),
  'missing',
  'unknown onramp_reference returns missing so Stripe retries if the row lands late'
);

select is(
  (select count(*)::integer from public.stripe_events where id = 'evt_missing_first'),
  0,
  'missing outcome cleans up stripe_events so the same event id can succeed on retry'
);

-- 4. Metadata mismatch does not settle a field_pool_gift as a project gift.
select is(
  public.apply_test_checkout_event(
    'evt_kind_mismatch',
    'checkout.session.completed',
    'cs_test_pool_gift_0001',
    'project',
    'escrowed'
  ),
  'ignored',
  'mismatched gift_kind metadata is ignored safely'
);

select is(
  (select status::text from public.field_pool_gifts where id = 'ad111111-1111-4111-8111-111111111111'),
  'pending',
  'mismatched metadata leaves the field pool gift pending'
);

-- 5. Paid field_pool checkout settles pending -> escrowed and updates live pool summary.
select is(
  public.apply_test_checkout_event(
    'evt_pool_paid_1',
    'checkout.session.completed',
    'cs_test_pool_gift_0001',
    'field_pool',
    'escrowed'
  ),
  'applied',
  'paid field pool checkout applies once'
);

select is(
  (select status::text from public.field_pool_gifts where id = 'ad111111-1111-4111-8111-111111111111'),
  'escrowed',
  'field pool gift status transitions to escrowed'
);

-- Verify public anon reader immediately sees 95% of the settled direct gift.
reset role;
set local role anon;
select is(
  (select from_direct_gifts_usd from public.field_pool_summary('environmental-science')),
  19.000000::numeric,
  'live field_pool_summary includes 95% of the settled direct gift'
);
reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

-- Replay of the same event returns duplicate.
select is(
  public.apply_test_checkout_event(
    'evt_pool_paid_1',
    'checkout.session.completed',
    'cs_test_pool_gift_0001',
    'field_pool',
    'escrowed'
  ),
  'duplicate',
  'replaying the same event id returns duplicate'
);

-- Late async_payment_failed on an already escrowed gift is ignored.
select is(
  public.apply_test_checkout_event(
    'evt_pool_late_fail',
    'checkout.session.async_payment_failed',
    'cs_test_pool_gift_0001',
    'field_pool',
    'refunded'
  ),
  'ignored',
  'late failure event does not overwrite an already escrowed gift'
);

select is(
  (select status::text from public.field_pool_gifts where id = 'ad111111-1111-4111-8111-111111111111'),
  'escrowed',
  'already escrowed field pool gift remains escrowed'
);

-- 6. Expired pending checkout closes as refunded without adding to pool summary.
select is(
  public.apply_test_checkout_event(
    'evt_pool_expired_2',
    'checkout.session.expired',
    'cs_test_pool_expired_0002',
    null,
    'refunded'
  ),
  'applied',
  'expired field pool checkout closes when gift_kind is omitted'
);

select is(
  (select status::text from public.field_pool_gifts where id = 'ad222222-2222-4222-8222-222222222222'),
  'refunded',
  'expired gift transitions from pending to refunded'
);

reset role;
set local role anon;
select is(
  (select from_direct_gifts_usd from public.field_pool_summary('environmental-science')),
  19.000000::numeric,
  'expired gift is excluded from live field_pool_summary'
);
reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

-- 7. Paid project donation settles pending -> escrowed and increments projects.escrow_balance_usdc.
select is(
  (select escrow_balance_usdc from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  40.000000::numeric,
  'fixture project escrow balance starts at 40.00'
);

select is(
  public.apply_test_checkout_event(
    'evt_project_paid_3',
    'checkout.session.completed',
    'cs_test_project_gift_0003',
    'project',
    'escrowed'
  ),
  'applied',
  'paid project checkout settles the donation row'
);

select is(
  (select status::text from public.donations where id = 'ad333333-3333-4333-8333-333333333333'),
  'escrowed',
  'project donation status transitions to escrowed'
);

select is(
  (select escrow_balance_usdc from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  49.000000::numeric,
  'settling a $10 project donation adds its $9.00 project share to escrow_balance_usdc'
);

-- Second distinct event on the same settled project donation does not double-increment escrow.
select is(
  public.apply_test_checkout_event(
    'evt_project_paid_3_second',
    'checkout.session.async_payment_succeeded',
    'cs_test_project_gift_0003',
    'project',
    'escrowed'
  ),
  'ignored',
  'second settlement event on an already escrowed project donation is ignored'
);

select is(
  (select escrow_balance_usdc from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  49.000000::numeric,
  'project escrow_balance_usdc is never double-incremented'
);

select * from finish();

rollback;
