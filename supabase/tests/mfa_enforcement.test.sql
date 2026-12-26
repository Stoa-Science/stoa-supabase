-- supabase/tests/mfa_enforcement.test.sql
-- Email sessions at AAL1 are held out of writes and private reads until a TOTP
-- factor raises them to AAL2. OAuth sessions (github, custom:orcid) and
-- anonymous readers keep their existing access. Profiles are public.users,
-- manuscripts are public.projects, revisions are public.commits.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

select no_plan();

\ir fixtures/rls_fixture.inc

-- Anonymous visitor.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select ok(
  exists (
    select 1 from public.projects where id = 'e5555555-5555-4555-8555-555555555555'
  ),
  'anonymous visitors can still read an active published project'
);
select ok(
  not exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'anonymous visitors still cannot read a draft'
);

-- Email password session at AAL1, the project lead.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1","amr":["password"],"app_metadata":{"provider":"email","providers":["email"]}}',
  true
);
set local role authenticated;

select ok(
  not exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'an email password session at aal1 cannot read a draft project'
);
select ok(
  exists (
    select 1 from public.projects where id = 'e5555555-5555-4555-8555-555555555555'
  ),
  'an email password session at aal1 can read an active published project'
);
select ok(
  not exists (
    select 1 from public.commits where commit_hash = repeat('2', 64)
  ),
  'an email password session at aal1 cannot read a draft revision'
);
select ok(
  exists (
    select 1 from public.commits where commit_hash = repeat('1', 64)
  ),
  'an email password session at aal1 can read a listed revision'
);
select lives_ok(
  $$update public.users set full_name = 'Blocked Edit' where id = 'a1111111-1111-4111-8111-111111111111'$$,
  'an email password session at aal1 cannot edit a profile'
);
select is(
  (select full_name from public.users where id = 'a1111111-1111-4111-8111-111111111111'),
  'River Lead',
  'the profile name is unchanged after a blocked edit'
);
select lives_ok(
  $$update public.projects set title = 'Blocked Edit' where id = 'e5555555-5555-4555-8555-555555555555'$$,
  'an email password session at aal1 cannot edit a project'
);
select is(
  (select title from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  'Open river study',
  'the project title is unchanged after a blocked edit'
);
select throws_ok(
  $$insert into public.review_threads (project_id, commit_hash, category, body)
    values ('e5555555-5555-4555-8555-555555555555', repeat('1', 64), 'question', 'nope')$$,
  '42501',
  NULL::text,
  'an email password session at aal1 cannot post a review'
);
select ok(
  not exists (
    select 1 from public.donations where id = 'b8888888-8888-4888-8888-888888888888'
  ),
  'an email password session at aal1 cannot read a gift on their project'
);

-- Email otp session at AAL1, same project lead.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1","amr":["otp"],"app_metadata":{"provider":"email","providers":["email"]}}',
  true
);
set local role authenticated;

select ok(
  not exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'an email otp session at aal1 cannot read a draft project'
);
select lives_ok(
  $$update public.projects set title = 'Blocked Edit' where id = 'e5555555-5555-4555-8555-555555555555'$$,
  'an email otp session at aal1 cannot edit a project'
);
select is(
  (select title from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  'Open river study',
  'the project title is unchanged after a blocked otp edit'
);
select ok(
  not exists (
    select 1 from public.donations where id = 'b8888888-8888-4888-8888-888888888888'
  ),
  'an email otp session at aal1 cannot read a gift on their project'
);

-- Email magiclink session at AAL1, same project lead.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1","amr":["magiclink"],"app_metadata":{"provider":"email","providers":["email"]}}',
  true
);
set local role authenticated;

select ok(
  not exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'an email magiclink session at aal1 cannot read a draft project'
);
select ok(
  not exists (
    select 1 from public.donations where id = 'b8888888-8888-4888-8888-888888888888'
  ),
  'an email magiclink session at aal1 cannot read a gift on their project'
);

-- Email session at AAL2 after enrolling a TOTP factor.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal2","amr":["password","totp"],"app_metadata":{"provider":"email","providers":["email"]}}',
  true
);
set local role authenticated;

select ok(
  exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'an email session at aal2 can read a draft project'
);
select lives_ok(
  $$update public.users set full_name = 'River Lead Second Factor' where id = 'a1111111-1111-4111-8111-111111111111'$$,
  'an email session at aal2 can edit a profile'
);
select is(
  (select full_name from public.users where id = 'a1111111-1111-4111-8111-111111111111'),
  'River Lead Second Factor',
  'the aal2 profile edit is stored'
);
select lives_ok(
  $$update public.projects set title = 'Open river study, revised' where id = 'e5555555-5555-4555-8555-555555555555'$$,
  'an email session at aal2 can edit a project'
);
select is(
  (select title from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  'Open river study, revised',
  'the aal2 project edit is stored'
);
select ok(
  exists (
    select 1 from public.donations where id = 'b8888888-8888-4888-8888-888888888888'
  ),
  'an email session at aal2 can read a gift on their project'
);

-- GitHub OAuth session at AAL1.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1","amr":["oauth"],"app_metadata":{"provider":"github","providers":["github"]}}',
  true
);
set local role authenticated;

select ok(
  exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'a github session at aal1 can read a draft project'
);
select lives_ok(
  $$update public.projects set plain_english_summary = 'Revised river gauge summary.' where id = 'e5555555-5555-4555-8555-555555555555'$$,
  'a github session at aal1 can edit a project'
);
select is(
  (select plain_english_summary from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  'Revised river gauge summary.',
  'the github session edit is stored'
);
select ok(
  exists (
    select 1 from public.donations where id = 'b8888888-8888-4888-8888-888888888888'
  ),
  'a github session at aal1 can read a gift on their project'
);

-- ORCID session at AAL1.
reset role;
select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1","amr":["oauth"],"app_metadata":{"provider":"custom:orcid","providers":["custom:orcid"]}}',
  true
);
set local role authenticated;

select ok(
  exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'an orcid session at aal1 can read a draft project'
);
select lives_ok(
  $$insert into public.review_threads (project_id, commit_hash, category, body)
    values (
      'e5555555-5555-4555-8555-555555555555',
      repeat('1', 64),
      'question',
      'The orcid session review is stored.'
    )$$,
  'an orcid session at aal1 can post a review'
);
select is(
  (
    select author_id::text
      from public.review_threads
     where body = 'The orcid session review is stored.'
  ),
  'a1111111-1111-4111-8111-111111111111',
  'the orcid review is attributed to the signed-in person'
);

select * from finish();

rollback;