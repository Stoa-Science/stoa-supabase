-- supabase/tests/forks_coauthors.test.sql
-- Project forks (Open Foundations and Derivative Studies), per-project commit
-- uniqueness, takedown exclusion on fork, license compatibility, consent-gated
-- co-author attribution, and researcher search.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

select no_plan();

\ir fixtures/rls_fixture.inc

-- Promote Field Reader to ORCID-verified researcher; add a fourth user as co-author candidate.
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
) values (
  '00000000-0000-0000-0000-000000000000',
  'e4444444-4444-4444-8444-000000000004',
  'authenticated', 'authenticated', 'coauthor-rls@stoa.test', 'not-a-real-secret', now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Dr. Ada Basin"}'::jsonb,
  now(), now(), '', '', '', ''
);

update public.users
   set orcid_id = '0000-0002-1825-0097',
       role = 'researcher',
       affiliation = 'Coastal Hydrology Lab'
 where id = 'b2222222-2222-4222-8222-222222222222';

update public.users
   set orcid_id = '0000-0001-5109-3700',
       role = 'researcher',
       affiliation = 'Estuary Observatory'
 where id = 'e4444444-4444-4444-8444-000000000004';

-- Seed object_blobs + live, restored, under_review, and taken_down artifacts on the listed project.
reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

insert into public.object_blobs (oid, size_bytes, storage_key, verified, verified_at)
values
  (repeat('a', 64), 100, 'blobs/sha256/aa/aa/' || repeat('a', 64), true, now()),
  (repeat('b', 64), 200, 'blobs/sha256/bb/bb/' || repeat('b', 64), true, now()),
  (repeat('c', 64), 300, 'blobs/sha256/cc/cc/' || repeat('c', 64), true, now()),
  (repeat('d', 64), 400, 'blobs/sha256/dd/dd/' || repeat('d', 64), true, now());

update public.lfs_objects
   set verified = true
 where project_id = 'e5555555-5555-4555-8555-555555555555'
   and oid = repeat('3', 64);

insert into public.published_artifacts (
  project_id, commit_hash, path, oid, size_bytes, kind, license, takedown_state, takedown_notice
) values
  ('e5555555-5555-4555-8555-555555555555', repeat('1', 64), 'manuscript.md', repeat('a', 64), 100, 'manuscript', 'cc-by-4.0', 'live', null),
  ('e5555555-5555-4555-8555-555555555555', repeat('1', 64), 'restored.csv', repeat('b', 64), 200, 'dataset', 'cc-by-4.0', 'restored', null),
  ('e5555555-5555-4555-8555-555555555555', repeat('1', 64), 'reviewing.csv', repeat('c', 64), 300, 'dataset', 'cc-by-4.0', 'under_review', 'Under review'),
  ('e5555555-5555-4555-8555-555555555555', repeat('1', 64), 'removed.pdf', repeat('d', 64), 400, 'supplement', 'cc-by-4.0', 'taken_down', 'Removed');

-- Seed an open_foundation CC0 study for adoption tests (as postgres with lead JWT for explicit UUID).
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);

insert into public.projects (
  id, title, plain_english_summary, technical_abstract, field_id, license, language_code
) values (
  'f5555555-5555-4555-8555-555555555555',
  'Open tidal benchmark',
  'Baseline water levels across three estuaries.',
  'Hourly sensor logs dedicated to the public domain.',
  (select id from public.taxonomy_nodes where slug = 'environmental-science'),
  'cc0-1.0',
  'en'
);

update public.projects
   set status = 'active'
 where id = 'f5555555-5555-4555-8555-555555555555';

reset role;
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

update public.projects
   set status = 'open_foundation'
 where id = 'f5555555-5555-4555-8555-555555555555';

-- 1. Fork validation as unverified donor (Kind Donor).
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
  $$select public.fork_project('d4444444-4444-4444-8444-444444444444')$$,
  'P0001',
  'only listed open projects can be forked',
  'a draft project cannot be forked'
);

select throws_ok(
  $$select public.fork_project('e5555555-5555-4555-8555-555555555555', 'Invalid CC0 fork', 'cc0-1.0'::public.project_license, false)$$,
  'P0001',
  'derivatives of CC BY 4.0 projects must stay CC BY 4.0',
  'a CC BY 4.0 project cannot be relicensed to CC0 1.0 on fork'
);

select throws_ok(
  $$select public.fork_project('f5555555-5555-4555-8555-555555555555', 'Donor adopt', 'cc0-1.0'::public.project_license, true)$$,
  '42501',
  'ORCID verification is required to adopt an open foundation',
  'an unverified donor cannot formally adopt an open foundation'
);

-- Donor can still fork a listed CC BY 4.0 project as a derivative study.
select lives_ok(
  $$select public.fork_project('e5555555-5555-4555-8555-555555555555', 'River replication 2027', null, false)$$,
  'a signed-in user can fork a listed CC BY 4.0 study'
);

select is(
  (select forked_from_project_id::text from public.projects where title = 'River replication 2027'),
  'e5555555-5555-4555-8555-555555555555',
  'fork records immutable upstream project lineage'
);

select is(
  (select forked_from_commit_hash from public.projects where title = 'River replication 2027'),
  repeat('1', 64),
  'fork records upstream head commit hash'
);

select is(
  (select license::text from public.projects where title = 'River replication 2027'),
  'cc-by-4.0',
  'fork inherits CC BY 4.0 license'
);

select is(
  (
    select author_id::text
      from public.commits
     where project_id = (select id from public.projects where title = 'River replication 2027')
       and commit_hash = repeat('1', 64)
  ),
  'a1111111-1111-4111-8111-111111111111',
  'inherited commits preserve the original commit author'
);

select is(
  (
    select verified
      from public.lfs_objects
     where project_id = (select id from public.projects where title = 'River replication 2027')
       and oid = repeat('3', 64)
  ),
  true,
  'inherited LFS pointers preserve verified state without duplicating blobs'
);

select is(
  (
    select string_agg(path, ',' order by path)
      from public.published_artifacts
     where project_id = (select id from public.projects where title = 'River replication 2027')
  ),
  'manuscript.md,restored.csv',
  'fork copies only live and restored artifacts and excludes under_review and taken_down files'
);

select throws_ok(
  $$update public.projects
       set forked_from_project_id = null
     where title = 'River replication 2027'$$,
  '42501',
  NULL::text,
  'forked_from_project_id is not writable by authenticated leads'
);

-- 2. ORCID-verified researcher adopts the open_foundation study.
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
  $$select public.fork_project('f5555555-5555-4555-8555-555555555555', 'Adopted tidal study', 'cc-by-4.0'::public.project_license, true)$$,
  'an ORCID-verified researcher can adopt an open foundation and choose CC BY 4.0 from CC0 1.0'
);

select is(
  (select successor_project_id from public.projects where id = 'f5555555-5555-4555-8555-555555555555'),
  (select id from public.projects where title = 'Adopted tidal study'),
  'adopting an open foundation sets successor_project_id atomically'
);

select throws_ok(
  $$select public.fork_project('f5555555-5555-4555-8555-555555555555', 'Second adopt', 'cc0-1.0'::public.project_license, true)$$,
  'P0001',
  'this open foundation already has a designated successor',
  'an already adopted open foundation cannot be adopted a second time'
);

-- Publishing the adopted study makes it show up in search_projects with lineage intact.
select lives_ok(
  $$update public.projects
       set status = 'active'
     where title = 'Adopted tidal study'$$,
  'adopted derivative study can publish'
);

select is(
  (
    select forked_from_project_id::text
      from public.search_projects(search_text => 'tidal')
     where title = 'Adopted tidal study'
  ),
  'f5555555-5555-4555-8555-555555555555',
  'search_projects returns forked_from_project_id for listed derivatives'
);

-- 3. Co-author attribution consent, search_researchers, and RLS.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);
set local role authenticated;

select is(
  (
    select id::text
      from public.search_researchers('https://orcid.org/0000-0001-5109-3700', 5)
     limit 1
  ),
  'e4444444-4444-4444-8444-000000000004',
  'search_researchers normalizes ORCID URLs'
);

select throws_ok(
  $$insert into public.project_contributors (project_id, user_id, role)
    values ('e5555555-5555-4555-8555-555555555555', 'a1111111-1111-4111-8111-111111111111', 'co_author')$$,
  'P0001',
  'project lead is already credited as lead author',
  'project lead cannot add themselves as a contributor'
);

select lives_ok(
  $$insert into public.project_contributors (project_id, user_id, role, credit_order, contribution_note)
    values ('e5555555-5555-4555-8555-555555555555', 'e4444444-4444-4444-8444-000000000004', 'co_author', 1, 'Field sampling and QC')$$,
  'project lead can invite a co-author'
);

select throws_ok(
  $$update public.project_contributors
       set status = 'accepted'
     where project_id = 'e5555555-5555-4555-8555-555555555555'
       and user_id = 'e4444444-4444-4444-8444-000000000004'$$,
  '42501',
  'only the invited contributor can accept or decline',
  'project lead cannot force a co-author to accept'
);

-- Anon must NOT see unaccepted invitations.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select is_empty(
  $$select id from public.project_contributors where project_id = 'e5555555-5555-4555-8555-555555555555'$$,
  'anonymous visitors do not see pending co-author invitations'
);

-- Invitee accepts, but cannot rewrite role or credit_order.
reset role;
select set_config('request.jwt.claim.sub', 'e4444444-4444-4444-8444-000000000004', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"e4444444-4444-4444-8444-000000000004","role":"authenticated"}',
  true
);
set local role authenticated;

select lives_ok(
  $$update public.project_contributors
       set status = 'accepted',
           role = 'contributor',
           credit_order = 99
     where project_id = 'e5555555-5555-4555-8555-555555555555'
       and user_id = 'e4444444-4444-4444-8444-000000000004'$$,
  'invited co-author can accept invitation'
);

select is(
  (
    select status::text || ':' || role::text || ':' || credit_order::text
      from public.project_contributors
     where project_id = 'e5555555-5555-4555-8555-555555555555'
       and user_id = 'e4444444-4444-4444-8444-000000000004'
  ),
  'accepted:co_author:1',
  'invitee acceptance leaves owner-managed role and order locked'
);

-- Unrelated stranger cannot insert themselves as a contributor.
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
  $$insert into public.project_contributors (project_id, user_id, role)
    values ('e5555555-5555-4555-8555-555555555555', 'c3333333-3333-4333-8333-333333333333', 'co_author')$$,
  '42501',
  NULL::text,
  'a stranger cannot self-invite as a co-author'
);

-- Anon sees the accepted co-author on the listed project.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select is(
  (select count(*)::int from public.project_contributors where project_id = 'e5555555-5555-4555-8555-555555555555'),
  1,
  'anonymous visitors see accepted co-authors on listed projects'
);

-- Accepted co-author can later withdraw credit (accepted -> declined).
reset role;
select set_config('request.jwt.claim.sub', 'e4444444-4444-4444-8444-000000000004', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"e4444444-4444-4444-8444-000000000004","role":"authenticated"}',
  true
);
set local role authenticated;

select lives_ok(
  $$update public.project_contributors
       set status = 'declined'
     where project_id = 'e5555555-5555-4555-8555-555555555555'
       and user_id = 'e4444444-4444-4444-8444-000000000004'$$,
  'accepted co-author can withdraw attribution at any time'
);

select * from finish();

rollback;
