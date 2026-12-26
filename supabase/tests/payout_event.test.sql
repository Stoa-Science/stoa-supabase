-- supabase/tests/payout_event.test.sql
-- A signed test payout applies once. Replaying the same event is a no-op.
-- Parameters are prefixed so they cannot clash with payouts.stripe_payout_id.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

select plan(16);

insert into auth.users (
  instance_id,
  id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  raw_app_meta_data,
  raw_user_meta_data,
  created_at,
  updated_at,
  confirmation_token,
  email_change,
  email_change_token_new,
  recovery_token
) values (
  '00000000-0000-0000-0000-000000000000',
  '11111111-1111-4111-8111-111111111111',
  'authenticated',
  'authenticated',
  'lead-payout@stoa.test',
  'not-a-real-secret',
  now(),
  '{"provider":"email","providers":["email"]}'::jsonb,
  '{}'::jsonb,
  now(),
  now(),
  '',
  '',
  '',
  ''
);

select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);

insert into public.projects (id, title, plain_english_summary, technical_abstract, field_id)
values (
  '22222222-2222-4222-8222-222222222222',
  'River gauge year',
  'We are counting how often the river tops its banks.',
  'Staff gauges read twice a day.',
  (select id from public.taxonomy_nodes where slug = 'environmental-science')
);

insert into public.tranches (id, project_id, commit_hash, amount_usdc_base, nonce, status)
values (
  '33333333-3333-4333-8333-333333333333',
  '22222222-2222-4222-8222-222222222222',
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  4500000,
  1,
  'unlocked'
);

insert into public.payouts (id, project_id, tranche_id, researcher_id, amount_usdc_base, status, test_mode)
values (
  '44444444-4444-4444-8444-444444444444',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '11111111-1111-4111-8111-111111111111',
  4500000,
  'pending',
  true
);

select set_config('request.jwt.claim.role', 'service_role', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"service_role"}',
  true
);

select is(
  public.apply_test_payout_event(
    'evt_paid_once',
    'payout.paid',
    '44444444-4444-4444-8444-444444444444',
    'po_test_1',
    'paid'
  ),
  'applied',
  'a test payout.paid event marks the bank transfer paid'
);

select is(
  (select status::text from public.payouts where id = '44444444-4444-4444-8444-444444444444'),
  'paid',
  'the payout row is paid'
);

select is(
  (select stripe_payout_id from public.payouts where id = '44444444-4444-4444-8444-444444444444'),
  'po_test_1',
  'the processor reference is stored without an ambiguous column'
);

select is(
  (select status::text from public.tranches where id = '33333333-3333-4333-8333-333333333333'),
  'paid',
  'the matching release is marked paid'
);

select is(
  public.apply_test_payout_event(
    'evt_paid_once',
    'payout.paid',
    '44444444-4444-4444-8444-444444444444',
    'po_test_1',
    'paid'
  ),
  'duplicate',
  'replaying the same event does not apply twice'
);

select is(
  (select count(*)::integer from public.stripe_events where id = 'evt_paid_once'),
  1,
  'the event ledger keeps a single row'
);

select is(
  public.apply_test_payout_event(
    'evt_paid_again',
    'payout.failed',
    '44444444-4444-4444-8444-444444444444',
    'po_test_late',
    'failed'
  ),
  'ignored',
  'a subsequent event on an already paid payout is ignored'
);

select throws_ok(
  $$select public.save_researcher_connect_account('11111111-1111-4111-8111-111111111111', 'acct_testdonor01')$$,
  '42501',
  'ORCID verification is required for bank payouts',
  'donors without verified ORCID cannot save a Stripe Connect account'
);

-- Promote the test user to an ORCID-verified researcher via service_role/owner setup.
update public.users
   set orcid_id = '0000-0002-1825-0097',
       role = 'researcher'
 where id = '11111111-1111-4111-8111-111111111111';

select throws_ok(
  $$select public.save_researcher_connect_account('11111111-1111-4111-8111-111111111111', '../evil')$$,
  'invalid connect account id',
  'malformed Stripe Connect account ids are rejected'
);

select is(
  public.save_researcher_connect_account('11111111-1111-4111-8111-111111111111', 'acct_testfirst001'),
  'acct_testfirst001',
  'first valid Stripe Connect account id is stored for a verified researcher'
);

select is(
  public.save_researcher_connect_account('11111111-1111-4111-8111-111111111111', 'acct_testsecond02'),
  'acct_testfirst001',
  'subsequent save calls return the canonical stored account id without overwriting'
);

select is(
  (select stripe_connect_account_id from public.users where id = '11111111-1111-4111-8111-111111111111'),
  'acct_testfirst001',
  'users.stripe_connect_account_id remains anchored to the first stored id'
);

-- Browser authenticated role cannot invoke Connect/payout RPCs or read stripe_connect_account_id.
set local role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);

select throws_ok(
  $$select public.save_researcher_connect_account('11111111-1111-4111-8111-111111111111', 'acct_stolen001')$$,
  '42501',
  null,
  'authenticated browser role cannot execute save_researcher_connect_account'
);

select throws_ok(
  $$select public.apply_test_payout_event('evt_auth_try', 'payout.paid', '44444444-4444-4444-8444-444444444444', 'po_bad', 'paid')$$,
  '42501',
  null,
  'authenticated browser role cannot execute apply_test_payout_event'
);

select ok(
  (select stripe_connect_account_id is null from public.sync_my_orcid()),
  'sync_my_orcid never exposes the stored stripe_connect_account_id'
);

select throws_ok(
  $$select stripe_connect_account_id from public.users$$,
  '42501',
  null,
  'authenticated browser role cannot select stripe_connect_account_id directly'
);

reset role;

select * from finish();

rollback;
