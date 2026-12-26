-- supabase/tests/rls_escalation.test.sql
-- Unrelated users, the project lead, the donor, and a forged service claim.
-- Profiles are public.users, manuscripts are public.projects, revisions are public.commits.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

select no_plan();

\ir fixtures/rls_fixture.inc

-- Unrelated signed-in person.
reset role;
select set_config('request.jwt.claim.sub', 'b2222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"b2222222-2222-4222-8222-222222222222","role":"authenticated"}',
  true
);
set local role authenticated;

select ok(
  not exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'an unrelated person cannot read a draft'
);
select ok(
  not exists (
    select 1 from public.commits where commit_hash = repeat('2', 64)
  ),
  'an unrelated person cannot read a draft revision'
);
select ok(
  not exists (
    select 1 from public.donations where id = 'b8888888-8888-4888-8888-888888888888'
  ),
  'an unrelated person cannot read a gift'
);
select ok(
  not exists (
    select 1 from public.payouts where id = 'f3333333-3333-4333-8333-333333333339'
  ),
  'an unrelated person cannot read someone else''s bank transfer'
);
select ok(
  public.project_escrow_balance('d4444444-4444-4444-8444-444444444444') is null,
  'an unrelated person cannot read a draft escrow balance'
);
select ok(
  public.project_escrow_balance('e5555555-5555-4555-8555-555555555555') = 40,
  'a signed-in person can read a listed escrow balance'
);
select lives_ok(
  $$update public.users set full_name = 'Name Taken' where id = 'a1111111-1111-4111-8111-111111111111'$$,
  'an unrelated profile update is a no-op rather than an error'
);
select is(
  (select full_name from public.users where id = 'a1111111-1111-4111-8111-111111111111'),
  'River Lead',
  'an unrelated person cannot rename the project lead'
);
select throws_ok(
  $$update public.users set role = 'admin' where id = 'b2222222-2222-4222-8222-222222222222'$$,
  '42501',
  NULL::text,
  'a signed-in person cannot grant themselves admin'
);
select throws_ok(
  $$update public.users set stripe_connect_account_id = 'acct_stolen' where id = 'b2222222-2222-4222-8222-222222222222'$$,
  '42501',
  NULL::text,
  'a signed-in person cannot write a payout account id'
);
select throws_ok(
  $$insert into public.users (id, full_name) values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab', 'Other')$$,
  '42501',
  NULL::text,
  'a signed-in person cannot insert a profile for someone else'
);
select throws_ok(
  $$insert into public.projects (title, plain_english_summary, technical_abstract, field_id, owner_id)
    values (
      'Stolen',
      'plain',
      'technical',
      (select id from public.taxonomy_nodes where slug = 'environmental-science'),
      'a1111111-1111-4111-8111-111111111111'
    )$$,
  '42501',
  NULL::text,
  'a draft cannot be filed under another person'
);
select lives_ok(
  $$update public.projects set title = 'Hijacked' where id = 'e5555555-5555-4555-8555-555555555555'$$,
  'an unrelated project update is a no-op'
);
select is(
  (select title from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  'Open river study',
  'an unrelated person cannot retitle a project'
);
select throws_ok(
  $$insert into public.commits (project_id, commit_hash, summary)
    values ('e5555555-5555-4555-8555-555555555555', repeat('7', 64), 'nope')$$,
  '42501',
  NULL::text,
  'an unrelated person cannot add a revision'
);
select throws_ok(
  $$insert into public.commits (project_id, commit_hash, summary, author_id)
    values (
      'e5555555-5555-4555-8555-555555555555',
      repeat('8', 64),
      'nope',
      'a1111111-1111-4111-8111-111111111111'
    )$$,
  '42501',
  NULL::text,
  'a revision cannot name another author'
);
select throws_ok(
  $$insert into public.lfs_objects (oid, project_id, size_bytes, verified)
    values (repeat('5', 64), 'e5555555-5555-4555-8555-555555555555', 1, true)$$,
  '42501',
  NULL::text,
  'an unrelated person cannot attach a dataset'
);
select throws_ok(
  $$insert into public.review_threads (project_id, commit_hash, category, body)
    values ('d4444444-4444-4444-8444-444444444444', repeat('2', 64), 'question', 'nope')$$,
  '42501',
  NULL::text,
  'an unrelated person cannot review a draft'
);
select lives_ok(
  $$insert into public.review_threads (project_id, commit_hash, category, body)
    values (
      'e5555555-5555-4555-8555-555555555555',
      repeat('1', 64),
      'reproducibility_check',
      'The gauge log matches the summary.'
    )$$,
  'an unrelated person can post on a listed project'
);
select is(
  (
    select author_id::text
      from public.review_threads
     where body = 'The gauge log matches the summary.'
  ),
  'b2222222-2222-4222-8222-222222222222',
  'a review is attributed to the signed-in person'
);
select throws_ok(
  $$insert into public.review_threads (project_id, commit_hash, category, body, author_id)
    values (
      'e5555555-5555-4555-8555-555555555555',
      repeat('1', 64),
      'question',
      'forged author',
      'a1111111-1111-4111-8111-111111111111'
    )$$,
  '42501',
  NULL::text,
  'a review cannot name another author'
);
select throws_ok(
  $$select token_hash from public.activity_heartbeats$$,
  '42501',
  NULL::text,
  'a signed-in person cannot read heartbeat token hashes'
);
select throws_ok(
  $$insert into public.activity_heartbeats (project_id, source, state, summary, signature, nonce)
    values (
      'e5555555-5555-4555-8555-555555555555',
      'osf',
      'recorded',
      'forged',
      repeat('f', 64),
      repeat('1', 32)
    )$$,
  '42501',
  NULL::text,
  'a signed-in person cannot insert a heartbeat'
);
select throws_ok(
  $$insert into public.osf_files (project_id, osf_file_id, name, path)
    values ('e5555555-5555-4555-8555-555555555555', 'evil', 'evil.csv', '/evil.csv')$$,
  '42501',
  NULL::text,
  'an unrelated person cannot attach an OSF file'
);
select lives_ok(
  $$update public.osf_files set name = 'hacked.csv' where id = 'e1111111-1111-4111-8111-111111111115'$$,
  'an unrelated OSF rename is a no-op'
);
select is(
  (select name from public.osf_files where id = 'e1111111-1111-4111-8111-111111111115'),
  'river-gauge.csv',
  'an unrelated person cannot rename an OSF file'
);
select lives_ok(
  $$delete from public.osf_files where id = 'e1111111-1111-4111-8111-111111111115'$$,
  'an unrelated OSF delete is a no-op'
);
select ok(
  exists (
    select 1 from public.osf_files where id = 'e1111111-1111-4111-8111-111111111115'
  ),
  'an unrelated person cannot delete an OSF file'
);
select throws_ok(
  $$insert into public.donations (project_id, amount_usd, donor_id)
    values (
      'e5555555-5555-4555-8555-555555555555',
      5,
      'a1111111-1111-4111-8111-111111111111'
    )$$,
  '42501',
  NULL::text,
  'a signed-in person cannot insert a gift'
);
select throws_ok(
  $$update public.donations set status = 'escrowed' where id = 'b8888888-8888-4888-8888-888888888888'$$,
  '42501',
  NULL::text,
  'a signed-in person cannot change gift status'
);
select throws_ok(
  $$update public.tranches set status = 'paid' where id = 'f1111111-1111-4111-8111-111111111117'$$,
  '42501',
  NULL::text,
  'a signed-in person cannot change a release'
);
select throws_ok(
  $$select nonce from public.tranches$$,
  '42501',
  NULL::text,
  'a signed-in person cannot read release nonces'
);
select throws_ok(
  $$insert into public.payouts (project_id, researcher_id, amount_usdc_base, test_mode)
    values (
      'e5555555-5555-4555-8555-555555555555',
      'b2222222-2222-4222-8222-222222222222',
      1,
      true
    )$$,
  '42501',
  NULL::text,
  'a signed-in person cannot create a bank transfer'
);
select throws_ok(
  $$select stripe_payout_id from public.payouts$$,
  '42501',
  NULL::text,
  'a signed-in person cannot read processor ids'
);
select throws_ok(
  $$select id from public.stripe_events$$,
  '42501',
  NULL::text,
  'a signed-in person cannot read the event ledger'
);
select throws_ok(
  $$insert into public.stripe_events (id, event_type) values ('evt_user', 'payout.paid')$$,
  '42501',
  NULL::text,
  'a signed-in person cannot write the event ledger'
);
select throws_ok(
  $$delete from public.stripe_events where id = 'evt_rls_fixture'$$,
  '42501',
  NULL::text,
  'a signed-in person cannot delete an event'
);
select throws_ok(
  $$select public.record_milestone_release(
      'e5555555-5555-4555-8555-555555555555',
      repeat('1', 64),
      1,
      99,
      'abc'
    )$$,
  '42501',
  NULL::text,
  'a signed-in person cannot unlock a tranche'
);
select throws_ok(
  $$select public.record_osf_heartbeat('node', 'summary', repeat('f', 64), repeat('1', 32), 'delivery')$$,
  '42501',
  NULL::text,
  'a signed-in person cannot record an OSF heartbeat'
);
select throws_ok(
  $$select public.consume_heartbeat_token(repeat('a', 64), repeat('e', 32), 'e5555555-5555-4555-8555-555555555555', 'active')$$,
  '42501',
  NULL::text,
  'a signed-in person cannot consume a heartbeat token'
);
select throws_ok(
  $$select public.mark_donation_escrowed('b8888888-8888-4888-8888-888888888888', repeat('a', 64))$$,
  '42501',
  NULL::text,
  'a signed-in person cannot mark a gift escrowed'
);

-- Forged service claim, still the authenticated database role.
reset role;
select set_config('request.jwt.claim.sub', 'b2222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"b2222222-2222-4222-8222-222222222222","role":"service_role"}',
  true
);
set local role authenticated;

select throws_ok(
  $$select public.apply_test_payout_event(
      'evt_forged',
      'payout.paid',
      'f3333333-3333-4333-8333-333333333339',
      'po_test_fixture',
      'paid'
    )$$,
  '42501',
  NULL::text,
  'a forged service claim cannot mark a bank transfer paid'
);
select throws_ok(
  $$select public.record_milestone_release(
      'e5555555-5555-4555-8555-555555555555',
      repeat('1', 64),
      1,
      99,
      'abc'
    )$$,
  '42501',
  NULL::text,
  'a forged service claim cannot unlock a tranche'
);

-- Project lead.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);
set local role authenticated;

select ok(
  exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'the project lead can read their draft'
);
select ok(
  public.project_escrow_balance('d4444444-4444-4444-8444-444444444444') = 12.5,
  'the project lead can read their draft escrow balance'
);
select ok(
  (select stripe_connect_account_id is null from public.sync_my_orcid()),
  'the profile rpc hides the payout account id'
);
select lives_ok(
  $$update public.users set full_name = 'River Lead Updated' where id = 'a1111111-1111-4111-8111-111111111111'$$,
  'the project lead can edit their own name'
);
select is(
  (select full_name from public.users where id = 'a1111111-1111-4111-8111-111111111111'),
  'River Lead Updated',
  'the project lead name change is stored'
);
select throws_ok(
  $$update public.users set role = 'admin' where id = 'a1111111-1111-4111-8111-111111111111'$$,
  '42501',
  NULL::text,
  'the project lead cannot grant themselves admin'
);
select throws_ok(
  $$select stripe_connect_account_id from public.users$$,
  '42501',
  NULL::text,
  'the project lead cannot read payout account ids through the table'
);
select throws_ok(
  $$update public.projects set status = 'halted' where id = 'e5555555-5555-4555-8555-555555555555'$$,
  'P0001',
  NULL::text,
  'the project lead cannot halt their own project'
);
select throws_ok(
  $$update public.projects set status = 'open_foundation' where id = 'e5555555-5555-4555-8555-555555555555'$$,
  'P0001',
  NULL::text,
  'the project lead cannot mark their project open for adoption'
);
select throws_ok(
  $$update public.projects set escrow_balance_usdc = 1 where id = 'e5555555-5555-4555-8555-555555555555'$$,
  '42501',
  NULL::text,
  'the project lead cannot write the escrow balance'
);
select throws_ok(
  $$update public.projects set escrow_contract_address = '0x0000000000000000000000000000000000000001' where id = 'e5555555-5555-4555-8555-555555555555'$$,
  '42501',
  NULL::text,
  'the project lead cannot write the escrow address'
);
select lives_ok(
  $$insert into public.commits (project_id, commit_hash, summary, is_milestone)
    values ('e5555555-5555-4555-8555-555555555555', repeat('6', 64), 'Winter note', false)$$,
  'the project lead can record a revision'
);
select is(
  (select author_id::text from public.commits where commit_hash = repeat('6', 64)),
  'a1111111-1111-4111-8111-111111111111',
  'a revision is attributed to the project lead'
);
select throws_ok(
  $$select token_hash from public.activity_heartbeats$$,
  '42501',
  NULL::text,
  'the project lead cannot read heartbeat token hashes'
);
select ok(
  not exists (
    select 1
      from public.activity_heartbeats
     where id = 'd1111111-1111-4111-8111-111111111112'
  ),
  'the project lead cannot read a superseded heartbeat'
);
select ok(
  exists (
    select 1 from public.donations where id = 'b8888888-8888-4888-8888-888888888888'
  ),
  'the project lead can read gifts on their project'
);
select ok(
  exists (
    select 1 from public.payouts where id = 'f3333333-3333-4333-8333-333333333339'
  ),
  'the project lead can read their bank transfer'
);
select throws_ok(
  $$select stripe_payout_id from public.payouts$$,
  '42501',
  NULL::text,
  'the project lead cannot read processor ids'
);
select throws_ok(
  $$update public.payouts set status = 'paid' where id = 'f3333333-3333-4333-8333-333333333339'$$,
  '42501',
  NULL::text,
  'the project lead cannot mark a bank transfer paid'
);
select throws_ok(
  $$select id from public.stripe_events$$,
  '42501',
  NULL::text,
  'the project lead cannot read the event ledger'
);
select throws_ok(
  $$insert into public.stripe_events (id, event_type) values ('evt_owner', 'payout.paid')$$,
  '42501',
  NULL::text,
  'the project lead cannot write the event ledger'
);
select throws_ok(
  $$select public.apply_test_payout_event(
      'evt_owner',
      'payout.paid',
      'f3333333-3333-4333-8333-333333333339',
      'po_test_fixture',
      'paid'
    )$$,
  '42501',
  NULL::text,
  'the project lead cannot apply a payout event'
);

-- Donor.
reset role;
select set_config('request.jwt.claim.sub', 'c3333333-3333-4333-8333-333333333333', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"c3333333-3333-4333-8333-333333333333","role":"authenticated"}',
  true
);
set local role authenticated;

select is(
  (select amount_usd::text from public.donations where id = 'b8888888-8888-4888-8888-888888888888'),
  '25.00',
  'the donor can read their own gift'
);
select ok(
  not exists (
    select 1 from public.payouts where id = 'f3333333-3333-4333-8333-333333333339'
  ),
  'the donor cannot read the project lead bank transfer'
);

-- Confirm the attacks did not stick, and the service role can still read the ledger.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

select is(
  (select stripe_connect_account_id from public.users where id = 'a1111111-1111-4111-8111-111111111111'),
  'acct_test_fixture',
  'the payout account id remains stored'
);
select is(
  (select full_name from public.users where id = 'a1111111-1111-4111-8111-111111111111'),
  'River Lead Updated',
  'only the project lead rename was stored'
);
select is(
  (select title from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  'Open river study',
  'the listed title was not overwritten'
);
select is(
  (select status::text from public.payouts where id = 'f3333333-3333-4333-8333-333333333339'),
  'pending',
  'the bank transfer was not marked paid'
);

set local role service_role;
select is(
  (select count(*)::int from public.stripe_events where id = 'evt_rls_fixture'),
  1,
  'the service role can read the event ledger'
);

select * from finish();

rollback;
