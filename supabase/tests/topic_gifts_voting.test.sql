-- supabase/tests/topic_gifts_voting.test.sql
-- Direct topic / field grant pool gifts (95% pool, 5% treasury), live balance
-- rollups without double-counting, NULL-safe donor attribution, and 501(c)(3)-safe
-- non-binding advisory field-pool voting with conflict-of-interest enforcement.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

select no_plan();

\ir fixtures/rls_fixture.inc

-- Seed a second listed project in environmental-science owned by Field Reader (explicit UUID via postgres).
reset role;
select set_config('request.jwt.claim.sub', 'b2222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"b2222222-2222-4222-8222-222222222222","role":"authenticated"}',
  true
);

insert into public.projects (
  id, title, plain_english_summary, technical_abstract, field_id, license
) values (
  'f6666666-6666-4666-8666-666666666666',
  'Estuary salinity probe',
  'Daily salinity readings along tidal channels.',
  'Conductivity logger transects across spring tides.',
  (select id from public.taxonomy_nodes where slug = 'environmental-science'),
  'cc-by-4.0'
);

update public.projects
   set status = 'active'
 where id = 'f6666666-6666-4666-8666-666666666666';

-- Make Field Reader an accepted co-author on River Lead's project for COI voting check.
reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

insert into public.project_contributors (project_id, user_id, invited_by, role, status, responded_at)
values (
  'e5555555-5555-4555-8555-555555555555',
  'b2222222-2222-4222-8222-222222222222',
  'a1111111-1111-4111-8111-111111111111',
  'co_author',
  'accepted',
  now()
);

-- 1. Field pool gift splits, taxonomy validation, and live rollup math.
-- Reject targeting a subfield as field_id.
select throws_ok(
  $$insert into public.field_pool_gifts (
      field_id, donor_id, amount_usd, amount_usdc_base, pool_share_base, treasury_share_base
    ) values (
      (select id from public.taxonomy_nodes where slug = 'ecology'),
      'c3333333-3333-4333-8333-333333333333',
      10.00, 10000000, 9500000, 500000
    )$$,
  'P0001',
  'field pool gift must target a taxonomy field',
  'field_pool_gifts rejects a subfield in field_id'
);

-- Reject mismatched subfield under wrong field.
select throws_ok(
  $$insert into public.field_pool_gifts (
      field_id, subfield_id, donor_id, amount_usd, amount_usdc_base, pool_share_base, treasury_share_base
    ) values (
      (select id from public.taxonomy_nodes where slug = 'environmental-science'),
      (select id from public.taxonomy_nodes where slug = 'artificial-intelligence'),
      'c3333333-3333-4333-8333-333333333333',
      10.00, 10000000, 9500000, 500000
    )$$,
  'P0001',
  'subfield does not belong to the chosen field',
  'field_pool_gifts rejects a mismatched subfield'
);

-- Record one escrowed project donation ($100 -> $5.00 discipline share) and one escrowed topic gift ($20 -> $19.00 pool share).
insert into public.donations (
  id, project_id, donor_id, amount_usd, amount_usdc_base,
  project_share_base, discipline_share_base, treasury_share_base, status
) values (
  'ab111111-1111-4111-8111-111111111111',
  'e5555555-5555-4555-8555-555555555555',
  'c3333333-3333-4333-8333-333333333333',
  100.00, 100000000, 90000000, 5000000, 5000000, 'escrowed'
);

insert into public.field_pool_gifts (
  id, field_id, subfield_id, donor_id, amount_usd, amount_usdc_base,
  pool_share_base, treasury_share_base, show_name, status
) values
  (
    'ac111111-1111-4111-8111-111111111111',
    (select id from public.taxonomy_nodes where slug = 'environmental-science'),
    (select id from public.taxonomy_nodes where slug = 'ecology'),
    'c3333333-3333-4333-8333-333333333333',
    20.00, 20000000, 0, 0, false, 'pending'
  ),
  (
    'ac222222-2222-4222-8222-222222222222',
    (select id from public.taxonomy_nodes where slug = 'environmental-science'),
    null,
    'b2222222-2222-4222-8222-222222222222',
    10.00, 10000000, 0, 0, false, 'escrowed'
  );

select is(
  (select pool_share_base::text || ':' || treasury_share_base::text
     from public.field_pool_gifts
    where id = 'ac111111-1111-4111-8111-111111111111'),
  '19000000:1000000',
  'enforce_field_pool_gift_split computes exact 95% pool and 5% treasury split'
);

select lives_ok(
  $$select public.mark_field_pool_gift_escrowed('ac111111-1111-4111-8111-111111111111', '0xpooltx1')$$,
  'service_role can mark a pending field pool gift escrowed'
);

-- Donor opts in to public name; stranger cannot alter it.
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
  $$update public.field_pool_gifts
       set show_name = true
     where id = 'ac111111-1111-4111-8111-111111111111'$$,
  'donor can opt in to public attribution on their own field pool gift'
);

-- Anon reads live summary ($5 project split + $19 + $9.50 direct = $33.50) and opted-in supporters only.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select is(
  (
    select round(from_project_splits_usd, 2)::text || ':' ||
           round(from_direct_gifts_usd, 2)::text || ':' ||
           round(total_pool_usd, 2)::text || ':' ||
           active_project_count::text
      from public.field_pool_summary('environmental-science')
  ),
  '5.00:28.50:33.50:2',
  'field_pool_summary combines 5% project splits and 95% direct topic gifts without double-counting'
);

select is(
  (
    select string_agg(donor_name || ':' || coalesce(subfield_slug, '') || ':' || amount_usd::text, ',')
      from public.field_pool_public_donors(
        (select id from public.taxonomy_nodes where slug = 'environmental-science')
      )
  ),
  'Kind Donor:ecology:20.00',
  'field_pool_public_donors returns only opted-in escrowed gifts'
);

-- 2. Advisory field-pool voting rules and privacy.
-- Seeded 2027-annual cycle is open and readable anonymously.
select is(
  (select slug from public.field_pool_cycles where status = 'open' limit 1),
  '2027-annual',
  'initial open advisory voting cycle is seeded and readable'
);

-- River Lead cannot vote for their own project.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);
set local role authenticated;

select throws_ok(
  $$insert into public.field_pool_votes (cycle_id, field_id, project_id)
    values (
      (select id from public.field_pool_cycles where slug = '2027-annual'),
      (select id from public.taxonomy_nodes where slug = 'environmental-science'),
      'e5555555-5555-4555-8555-555555555555'
    )$$,
  'P0001',
  'project leads cannot vote for their own project',
  'project lead cannot cast an advisory vote for their own study'
);

-- Field Reader is an accepted co-author on e555... and cannot vote for it either.
reset role;
select set_config('request.jwt.claim.sub', 'b2222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"b2222222-2222-4222-8222-222222222222","role":"authenticated"}',
  true
);
set local role authenticated;

select throws_ok(
  $$insert into public.field_pool_votes (cycle_id, field_id, project_id)
    values (
      (select id from public.field_pool_cycles where slug = '2027-annual'),
      (select id from public.taxonomy_nodes where slug = 'environmental-science'),
      'e5555555-5555-4555-8555-555555555555'
    )$$,
  'P0001',
  'co-authors cannot vote for their own project',
  'accepted co-author cannot vote for their own project'
);

-- Kind Donor votes for River Lead's study, tries a draft (rejected), then moves their signal to Field Reader's study.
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
  $$insert into public.field_pool_votes (cycle_id, field_id, project_id)
    values (
      (select id from public.field_pool_cycles where slug = '2027-annual'),
      (select id from public.taxonomy_nodes where slug = 'environmental-science'),
      'd4444444-4444-4444-8444-444444444444'
    )$$,
  'P0001',
  'project is not eligible for advisory field-pool voting',
  'draft projects cannot receive advisory votes'
);

select throws_ok(
  $$insert into public.field_pool_votes (cycle_id, field_id, project_id)
    values (
      (select id from public.field_pool_cycles where slug = '2027-annual'),
      (select id from public.taxonomy_nodes where slug = 'computer-science'),
      'e5555555-5555-4555-8555-555555555555'
    )$$,
  'P0001',
  'project does not belong to this field pool',
  'cannot vote for a project under a mismatched field pool'
);

select lives_ok(
  $$insert into public.field_pool_votes (cycle_id, field_id, project_id, rationale)
    values (
      (select id from public.field_pool_cycles where slug = '2027-annual'),
      (select id from public.taxonomy_nodes where slug = 'environmental-science'),
      'e5555555-5555-4555-8555-555555555555',
      'Strong open baseline dataset'
    )$$,
  'signed-in voter can cast one advisory signal per field per cycle'
);

select throws_ok(
  $$insert into public.field_pool_votes (cycle_id, field_id, project_id)
    values (
      (select id from public.field_pool_cycles where slug = '2027-annual'),
      (select id from public.taxonomy_nodes where slug = 'environmental-science'),
      'f6666666-6666-4666-8666-666666666666'
    )$$,
  '23505',
  NULL::text,
  'a voter cannot cast two separate votes in the same field and cycle'
);

select lives_ok(
  $$update public.field_pool_votes
       set project_id = 'f6666666-6666-4666-8666-666666666666'
     where cycle_id = (select id from public.field_pool_cycles where slug = '2027-annual')
       and field_id = (select id from public.taxonomy_nodes where slug = 'environmental-science')$$,
  'voter can move their advisory signal while the cycle is open'
);

-- Another authenticated user cannot read Kind Donor's private vote row, only aggregate standings.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);
set local role authenticated;

select is_empty(
  $$select id from public.field_pool_votes$$,
  'individual advisory vote rows stay private to the voter'
);

select is(
  (
    select advisory_vote_count::int
      from public.field_pool_standings(
        (select id from public.field_pool_cycles where slug = '2027-annual'),
        (select id from public.taxonomy_nodes where slug = 'environmental-science')
      )
     where project_id = 'f6666666-6666-4666-8666-666666666666'
  ),
  1,
  'field_pool_standings exposes public aggregate counts for eligible projects'
);

-- Closing the cycle blocks vote withdrawal and new votes.
reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

update public.field_pool_cycles
   set status = 'closed'
 where slug = '2027-annual';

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
  $$delete from public.field_pool_votes
     where cycle_id = (select id from public.field_pool_cycles where slug = '2027-annual')$$,
  'P0001',
  'votes cannot be withdrawn after the advisory cycle closes',
  'votes cannot be withdrawn after a cycle closes'
);

select * from finish();

rollback;
