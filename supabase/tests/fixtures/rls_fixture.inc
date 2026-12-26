-- supabase/tests/fixtures/rls_fixture.inc
-- Shared rows for the row level security penetration tests.
-- Included inside the caller transaction. Not a test by itself.
-- The name is not .sql: pg_prove recurses supabase/tests and would run a .sql file.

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
) values
  (
    '00000000-0000-0000-0000-000000000000',
    'a1111111-1111-4111-8111-111111111111',
    'authenticated',
    'authenticated',
    'lead-rls@stoa.test',
    'not-a-real-secret',
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"full_name":"River Lead"}'::jsonb,
    now(),
    now(),
    '',
    '',
    '',
    ''
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    'b2222222-2222-4222-8222-222222222222',
    'authenticated',
    'authenticated',
    'stranger-rls@stoa.test',
    'not-a-real-secret',
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"full_name":"Field Reader"}'::jsonb,
    now(),
    now(),
    '',
    '',
    '',
    ''
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    'c3333333-3333-4333-8333-333333333333',
    'authenticated',
    'authenticated',
    'donor-rls@stoa.test',
    'not-a-real-secret',
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"full_name":"Kind Donor"}'::jsonb,
    now(),
    now(),
    '',
    '',
    '',
    ''
  );

update public.users
   set stripe_connect_account_id = 'acct_test_fixture'
 where id = 'a1111111-1111-4111-8111-111111111111';

select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);

insert into public.projects (id, title, plain_english_summary, technical_abstract, field_id)
values
  (
    'd4444444-4444-4444-8444-444444444444',
    'Hidden gauge notes',
    'A draft that is not listed yet.',
    'Staff gauges, not yet shared.',
    (select id from public.taxonomy_nodes where slug = 'environmental-science')
  ),
  (
    'e5555555-5555-4555-8555-555555555555',
    'Open river study',
    'How often the river tops its banks.',
    'Twice-daily staff gauge readings.',
    (select id from public.taxonomy_nodes where slug = 'environmental-science')
  );

update public.projects
   set status = 'active',
       license = 'cc-by-4.0'
 where id = 'e5555555-5555-4555-8555-555555555555';

insert into public.commits (project_id, commit_hash, summary, is_milestone)
values
  (
    'd4444444-4444-4444-8444-444444444444',
    repeat('2', 64),
    'Draft revision',
    false
  ),
  (
    'e5555555-5555-4555-8555-555555555555',
    repeat('1', 64),
    'Listed revision',
    false
  );

insert into public.lfs_objects (oid, project_id, size_bytes, verified)
values
  (repeat('4', 64), 'd4444444-4444-4444-8444-444444444444', 12, false),
  (repeat('3', 64), 'e5555555-5555-4555-8555-555555555555', 24, false);

insert into public.review_threads (id, project_id, commit_hash, category, body)
values (
  'a7777777-7777-4777-8777-777777777777',
  'e5555555-5555-4555-8555-555555555555',
  repeat('1', 64),
  'question',
  'Seed note from the project lead.'
);

insert into public.osf_files (id, project_id, osf_file_id, name, path)
values
  (
    'e2222222-2222-4222-8222-222222222226',
    'd4444444-4444-4444-8444-444444444444',
    'draft-file',
    'draft-gauge.csv',
    '/draft-gauge.csv'
  ),
  (
    'e1111111-1111-4111-8111-111111111115',
    'e5555555-5555-4555-8555-555555555555',
    'public-file',
    'river-gauge.csv',
    '/river-gauge.csv'
  );

insert into public.activity_heartbeats (
  id, project_id, source, state, summary, token_hash, signature, nonce, expires_at
) values
  (
    'c9999999-9999-4999-8999-999999999999',
    'e5555555-5555-4555-8555-555555555555',
    'email',
    'pending',
    'Waiting for a check-in',
    repeat('a', 64),
    repeat('d', 64),
    repeat('e', 32),
    now() + interval '1 day'
  ),
  (
    'd1111111-1111-4111-8111-111111111112',
    'e5555555-5555-4555-8555-555555555555',
    'email',
    'superseded',
    'An older check-in',
    repeat('b', 64),
    repeat('d', 64),
    repeat('e', 32),
    now() + interval '1 day'
  ),
  (
    'd2222222-2222-4222-8222-222222222223',
    'd4444444-4444-4444-8444-444444444444',
    'email',
    'pending',
    'Draft check-in',
    repeat('c', 64),
    repeat('d', 64),
    repeat('e', 32),
    now() + interval '1 day'
  );

insert into public.activity_heartbeats (
  id, project_id, source, state, summary, signature, nonce, delivery_id
) values (
  'd3333333-3333-4333-8333-333333333334',
  'e5555555-5555-4555-8555-555555555555',
  'osf',
  'recorded',
  'System update: active dataset revision logged via OSF',
  repeat('f', 64),
  repeat('0', 32),
  'delivery-rls-fixture'
);

select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

insert into public.donations (id, project_id, donor_id, amount_usd, status)
values (
  'b8888888-8888-4888-8888-888888888888',
  'e5555555-5555-4555-8555-555555555555',
  'c3333333-3333-4333-8333-333333333333',
  25.00,
  'pending'
);

update public.projects
   set escrow_balance_usdc = 12.5
 where id = 'd4444444-4444-4444-8444-444444444444';

update public.projects
   set escrow_balance_usdc = 40
 where id = 'e5555555-5555-4555-8555-555555555555';

insert into public.tranches (id, project_id, commit_hash, amount_usdc_base, nonce, status)
values
  (
    'f2222222-2222-4222-8222-222222222228',
    'd4444444-4444-4444-8444-444444444444',
    repeat('2', 64),
    1000000,
    1,
    'locked'
  ),
  (
    'f1111111-1111-4111-8111-111111111117',
    'e5555555-5555-4555-8555-555555555555',
    repeat('1', 64),
    1000000,
    1,
    'unlocked'
  );

insert into public.payouts (
  id, project_id, tranche_id, researcher_id, amount_usdc_base, status, test_mode
) values (
  'f3333333-3333-4333-8333-333333333339',
  'e5555555-5555-4555-8555-555555555555',
  'f1111111-1111-4111-8111-111111111117',
  'a1111111-1111-4111-8111-111111111111',
  1000000,
  'pending',
  true
);

insert into public.stripe_events (id, event_type)
values ('evt_rls_fixture', 'payout.paid');

select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', '', true);
select set_config('request.jwt.claims', '{}', true);
