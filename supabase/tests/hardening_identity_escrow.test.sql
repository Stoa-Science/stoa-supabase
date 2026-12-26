-- supabase/tests/hardening_identity_escrow.test.sql
-- ORCID promotion from a non-bypassrls role, orphaned gift edits, and
-- milestone release recording after the project row is locked.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

select no_plan();

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
) values
  (
    '00000000-0000-0000-0000-000000000000',
    '17111111-1111-4111-8111-111111111111',
    'authenticated', 'authenticated', 'lead-hardening@stoa.test', 'not-a-real-secret', now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"River Lead"}'::jsonb,
    now(), now(), '', '', '', ''
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '17222222-2222-4222-8222-222222222222',
    'authenticated', 'authenticated', 'donor-hardening@stoa.test', 'not-a-real-secret', now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Kind Donor"}'::jsonb,
    now(), now(), '', '', '', ''
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '17333333-3333-4333-8333-333333333333',
    'authenticated', 'authenticated', 'promote-hardening@stoa.test', 'not-a-real-secret', now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"New Researcher"}'::jsonb,
    now(), now(), '', '', '', ''
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    '17444444-4444-4444-8444-444444444444',
    'authenticated', 'authenticated', 'moderator-hardening@stoa.test', 'not-a-real-secret', now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Desk Moderator"}'::jsonb,
    now(), now(), '', '', '', ''
  );

update public.users
   set role = 'moderator'
 where id = '17444444-4444-4444-8444-444444444444';

select set_config('request.jwt.claim.sub', '17111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"17111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);

insert into public.projects (id, title, plain_english_summary, technical_abstract, field_id)
values (
  '17555555-5555-4555-8555-555555555555',
  'Gauge year',
  'We are counting high water days.',
  'Staff gauges read twice a day.',
  (select id from public.taxonomy_nodes where slug = 'environmental-science')
);

select set_config('request.jwt.claim.role', 'service_role', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"17111111-1111-4111-8111-111111111111","role":"service_role"}',
  true
);

update public.projects
   set escrow_balance_usdc = 10
 where id = '17555555-5555-4555-8555-555555555555';

select is(
  (select status::text from public.projects where id = '17555555-5555-4555-8555-555555555555'),
  'draft',
  'the project is still a draft when the first release is recorded'
);

select lives_ok(
  $$select public.record_milestone_release(
      '17555555-5555-4555-8555-555555555555',
      repeat('a', 64),
      1000000,
      1,
      'tx-draft'
    )$$,
  'a draft project can record a release that already happened on chain'
);

select is(
  public.record_milestone_release(
    '17555555-5555-4555-8555-555555555555',
    repeat('a', 64),
    1000000,
    1,
    'tx-draft-again'
  ),
  (
    select id from public.tranches
     where project_id = '17555555-5555-4555-8555-555555555555'
       and commit_hash = repeat('a', 64)
  ),
  'recording the same commit again returns the existing tranche'
);

select is(
  (select escrow_balance_usdc from public.projects where id = '17555555-5555-4555-8555-555555555555'),
  9::numeric,
  'the duplicate record does not debit escrow twice'
);

update public.projects
   set status = 'paused',
       license = 'cc-by-4.0'
 where id = '17555555-5555-4555-8555-555555555555';

select ok(
  public.record_milestone_release(
    '17555555-5555-4555-8555-555555555555',
    repeat('b', 64),
    1000000,
    2,
    'tx-paused'
  ) is not null,
  'a paused project can still record an on-chain release'
);

update public.projects
   set status = 'halted'
 where id = '17555555-5555-4555-8555-555555555555';

select ok(
  public.record_milestone_release(
    '17555555-5555-4555-8555-555555555555',
    repeat('c', 64),
    1000000,
    3,
    'tx-halted'
  ) is not null,
  'a halted project can still record an on-chain release'
);

select is(
  (select escrow_balance_usdc from public.projects where id = '17555555-5555-4555-8555-555555555555'),
  7::numeric,
  'each distinct release debits escrow once'
);

select throws_ok(
  $$select public.record_milestone_release(
      '17555555-5555-4555-8555-555555555555',
      repeat('d', 64),
      100000000,
      4,
      'tx-over'
    )$$,
  'P0001',
  'insufficient project escrow balance',
  'a release larger than the escrow balance is refused'
);

select is(
  (select count(*)::integer from public.tranches where commit_hash = repeat('d', 64)),
  0,
  'a refused release does not leave a tranche row'
);

insert into public.tranches (id, project_id, commit_hash, amount_usdc_base, nonce, status, tx_hash)
values (
  '17999999-9999-4999-8999-999999999999',
  '17555555-5555-4555-8555-555555555555',
  repeat('e', 64),
  1000000,
  9,
  'unlocked',
  'tx-existing'
);

select is(
  public.record_milestone_release(
    '17555555-5555-4555-8555-555555555555',
    repeat('e', 64),
    1000000,
    9,
    'tx-existing-race'
  ),
  '17999999-9999-4999-8999-999999999999'::uuid,
  'a release found after the row lock returns the existing id'
);

select is(
  (select escrow_balance_usdc from public.projects where id = '17555555-5555-4555-8555-555555555555'),
  7::numeric,
  'finding an existing release does not debit escrow'
);

select ok(
  strpos(def, 'for update') > 0
  and strpos(def, 'for update') < strpos(def, 'from public.tranches')
  and strpos(def, 'paused') = 0,
  'the release lookup follows the project lock and does not read project status'
) from (
  select pg_get_functiondef('public.record_milestone_release(uuid,text,bigint,bigint,text)'::regprocedure) as def
) as source;

-- Gifts. service_role keeps the donor id. A cleared session stores a null donor.
insert into public.donations (id, project_id, donor_id, amount_usd, status)
values (
  '17777777-7777-4777-8777-777777777777',
  '17555555-5555-4555-8555-555555555555',
  '17222222-2222-4222-8222-222222222222',
  8.00,
  'escrowed'
);

select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', '', true);
select set_config('request.jwt.claims', '{}', true);

insert into public.donations (id, project_id, donor_id, amount_usd, status, show_name)
values (
  '17666666-6666-4666-8666-666666666666',
  '17555555-5555-4555-8555-555555555555',
  null,
  5.00,
  'escrowed',
  false
);

select is(
  (select donor_id from public.donations where id = '17666666-6666-4666-8666-666666666666'),
  null,
  'the orphaned gift has no donor'
);

select lives_ok(
  $$update public.donations set show_name = true where id = '17666666-6666-4666-8666-666666666666'$$,
  'postgres can edit a gift whose donor was deleted'
);

select is(
  (select show_name from public.donations where id = '17666666-6666-4666-8666-666666666666'),
  true,
  'the orphaned gift keeps the name flag postgres set'
);

select lives_ok(
  $$update public.donations set amount_usd = 1 where id = '17666666-6666-4666-8666-666666666666'$$,
  'postgres can submit an amount edit on an orphaned gift'
);

select is(
  (select amount_usd from public.donations where id = '17666666-6666-4666-8666-666666666666'),
  5.00,
  'the orphaned gift amount stays frozen'
);

select throws_ok(
  $$update public.donations set show_name = false where id = '17777777-7777-4777-8777-777777777777'$$,
  'P0001',
  'only the donor can change attribution',
  'postgres cannot change attribution while the donor still exists'
);

create role stoa_plain_editor noinherit nologin nosuperuser nobypassrls;
grant stoa_plain_editor to postgres;
grant usage on schema public to stoa_plain_editor;
grant select, update on public.donations to stoa_plain_editor;
create policy donations_test_plain_editor_select
  on public.donations
  for select
  to stoa_plain_editor
  using (true);
create policy donations_test_plain_editor
  on public.donations
  for update
  to stoa_plain_editor
  using (true)
  with check (true);

select throws_ok(
  $test$do $body$
    begin
      execute 'set local role stoa_plain_editor';
      update public.donations
         set show_name = false
       where id = '17666666-6666-4666-8666-666666666666';
    end
    $body$;$test$,
  'P0001',
  'only the donor can change attribution',
  'a normal role cannot edit an orphaned gift'
);

select set_config('request.jwt.claim.sub', '17222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"17222222-2222-4222-8222-222222222222","role":"authenticated"}',
  true
);
set local role authenticated;
select lives_ok(
  $$update public.donations set show_name = true where id = '17777777-7777-4777-8777-777777777777'$$,
  'the donor can still change their own name flag'
);
reset role;

select is(
  (select show_name from public.donations where id = '17777777-7777-4777-8777-777777777777'),
  true,
  'the donor name flag is stored'
);

-- Identity promotion. The writer is not a superuser and cannot bypass row security.
-- A temp security-definer helper inserts into auth.identities (owned by
-- supabase_auth_admin on Postgres 17) while current_setting('role', true) stays
-- stoa_identity_writer inside guard_user_update.
create role stoa_identity_writer noinherit nologin nosuperuser nobypassrls;
grant stoa_identity_writer to postgres;

create function pg_temp.insert_test_identity(
  p_id uuid,
  p_user_id uuid,
  p_identity_data jsonb,
  p_provider text,
  p_provider_id text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into auth.identities (
    id, user_id, identity_data, provider, provider_id, created_at, updated_at
  ) values (
    p_id, p_user_id, p_identity_data, p_provider, p_provider_id, now(), now()
  );
end;
$$;

grant execute on function pg_temp.insert_test_identity(uuid, uuid, jsonb, text, text)
  to stoa_identity_writer;

select ok(
  not rolsuper and not rolbypassrls,
  'the identity writer used for promotion is not a superuser'
) from pg_roles
 where rolname = 'stoa_identity_writer';

select lives_ok(
  $test$do $body$
    begin
      execute 'set local role stoa_identity_writer';
      perform pg_temp.insert_test_identity(
        '17888888-8888-4888-8888-888888888888',
        '17333333-3333-4333-8333-333333333333',
        jsonb_build_object('sub', '0000-0002-4821-9132'),
        'custom:orcid',
        '0000-0002-4821-9132'
      );
      execute 'reset role';
    end
    $body$;$test$,
  'orcid promotion runs as a role without bypassrls'
);

select is(
  (select role::text from public.users where id = '17333333-3333-4333-8333-333333333333'),
  'researcher',
  'linking ORCID promotes a donor to researcher'
);

select is(
  (select orcid_id from public.users where id = '17333333-3333-4333-8333-333333333333'),
  '0000-0002-4821-9132',
  'linking ORCID stores the iD'
);

select lives_ok(
  $test$do $body$
    begin
      execute 'set local role stoa_identity_writer';
      perform pg_temp.insert_test_identity(
        '17888888-8888-4888-8888-888888888801',
        '17444444-4444-4444-8444-444444444444',
        jsonb_build_object('sub', '0000-0003-1234-5678'),
        'custom:orcid',
        '0000-0003-1234-5678'
      );
      execute 'reset role';
    end
    $body$;$test$,
  'orcid promotion also runs for a moderator'
);

select is(
  (select role::text from public.users where id = '17444444-4444-4444-8444-444444444444'),
  'moderator',
  'linking ORCID does not demote a moderator'
);

select is(
  (select orcid_id from public.users where id = '17444444-4444-4444-8444-444444444444'),
  '0000-0003-1234-5678',
  'a moderator still receives the ORCID iD'
);

select lives_ok(
  $test$do $body$
    begin
      execute 'set local role stoa_identity_writer';
      perform pg_temp.insert_test_identity(
        '17888888-8888-4888-8888-888888888802',
        '17222222-2222-4222-8222-222222222222',
        jsonb_build_object('sub', '884422', 'email', 'donor-hardening@stoa.test'),
        'github',
        '884422'
      );
      execute 'reset role';
    end
    $body$;$test$,
  'a non-ORCID identity can be stored'
);

select is(
  (select role::text from public.users where id = '17222222-2222-4222-8222-222222222222'),
  'donor',
  'GitHub does not promote a donor'
);

select is(
  current_setting('stoa.allow_profile_promotion', true),
  'off',
  'the promotion flag is turned off before the identity trigger returns'
);

select ok(
  strpos(
    pg_get_functiondef('public.handle_new_identity()'::regprocedure),
    'stoa.allow_profile_promotion'
  ) > 0,
  'handle_new_identity sets the promotion flag'
);

select * from finish();

rollback;
