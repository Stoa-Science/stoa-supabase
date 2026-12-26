-- supabase/tests/donor_attribution.test.sql
-- Opt-in names stay off the public list until the donor asks, and only that
-- donor can change the flag.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

select no_plan();

\ir fixtures/rls_fixture.inc

reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

insert into public.donations (id, project_id, donor_id, amount_usd, status, show_name)
values
  (
    'aa111111-1111-4111-8111-111111111111',
    'e5555555-5555-4555-8555-555555555555',
    'c3333333-3333-4333-8333-333333333333',
    25.00,
    'escrowed',
    true
  ),
  (
    'aa222222-2222-4222-8222-222222222222',
    'e5555555-5555-4555-8555-555555555555',
    'b2222222-2222-4222-8222-222222222222',
    9.00,
    'escrowed',
    false
  ),
  (
    'aa333333-3333-4333-8333-333333333333',
    'd4444444-4444-4444-8444-444444444444',
    'c3333333-3333-4333-8333-333333333333',
    3.00,
    'escrowed',
    true
  );

reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select ok(
  has_function_privilege('anon', 'public.project_public_donors(uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.project_public_donors(uuid)', 'execute'),
  'anonymous and signed-in visitors can read the public supporter list'
);

select is(
  (
    select string_agg(donor_name || ' ' || amount_usd::text, E'\n' order by donor_name)
      from public.project_public_donors('e5555555-5555-4555-8555-555555555555')
  ),
  'Kind Donor 25.00',
  'anonymous visitors see only the opted-in name and amount'
);

select is_empty(
  $$select donor_name from public.project_public_donors('d4444444-4444-4444-8444-444444444444')$$,
  'anonymous visitors see no supporters on a draft'
);

select throws_ok(
  $$update public.donations set show_name = true where id = 'aa222222-2222-4222-8222-222222222222'$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot change a donor name flag'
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

select lives_ok(
  $$update public.donations set show_name = false where id = 'aa111111-1111-4111-8111-111111111111'$$,
  'a project lead update of someone else''s name flag is a no-op'
);

reset role;
select is(
  (select show_name from public.donations where id = 'aa111111-1111-4111-8111-111111111111'),
  true,
  'the project lead cannot hide an opted-in name'
);

-- The other donor.
reset role;
select set_config('request.jwt.claim.sub', 'b2222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"b2222222-2222-4222-8222-222222222222","role":"authenticated"}',
  true
);
set local role authenticated;

select lives_ok(
  $$update public.donations set show_name = true where id = 'aa111111-1111-4111-8111-111111111111'$$,
  'another donor cannot target someone else''s gift'
);

reset role;
select is(
  (select show_name from public.donations where id = 'aa111111-1111-4111-8111-111111111111'),
  true,
  'another donor cannot change someone else''s name flag'
);

-- The donor who owns the gift.
reset role;
select set_config('request.jwt.claim.sub', 'c3333333-3333-4333-8333-333333333333', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"c3333333-3333-4333-8333-333333333333","role":"authenticated"}',
  true
);
set local role authenticated;

select lives_ok(
  $$update public.donations set show_name = false where id = 'aa111111-1111-4111-8111-111111111111'$$,
  'the donor can hide their own name'
);
select is(
  (select show_name from public.donations where id = 'aa111111-1111-4111-8111-111111111111'),
  false,
  'the donor name flag is stored as hidden'
);
select lives_ok(
  $$update public.donations set show_name = true where id = 'aa111111-1111-4111-8111-111111111111'$$,
  'the donor can show their own name again'
);
select is(
  (select show_name from public.donations where id = 'aa111111-1111-4111-8111-111111111111'),
  true,
  'the donor name flag is stored as shown'
);
select throws_ok(
  $$update public.donations set amount_usd = 1 where id = 'aa111111-1111-4111-8111-111111111111'$$,
  '42501',
  NULL::text,
  'the donor cannot change the gift amount'
);

select * from finish();

rollback;
