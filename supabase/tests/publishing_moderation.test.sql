-- supabase/tests/publishing_moderation.test.sql
-- Licensing, language metadata, object_blobs isolation, lfs_objects hardening,
-- published_artifacts visibility, content_reports rate limiting, append-only
-- moderation_actions, and language/takedown filtering in search_projects.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

select no_plan();

\ir fixtures/rls_fixture.inc

-- Add a moderator user for moderation workflow assertions.
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
) values (
  '00000000-0000-0000-0000-000000000000',
  'd4444444-4444-4444-8444-000000000009',
  'authenticated', 'authenticated', 'mod-rls@stoa.test', 'not-a-real-secret', now(),
  '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Porch Moderator"}'::jsonb,
  now(), now(), '', '', '', ''
);

update public.users
   set role = 'moderator'
 where id = 'd4444444-4444-4444-8444-000000000009';

-- 1. Licensing and language constraints for project leads.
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
  $$update public.projects
       set status = 'active'
     where id = 'd4444444-4444-4444-8444-444444444444'$$,
  'P0001',
  'a license is required before publishing',
  'a draft cannot publish without choosing a license'
);

select throws_ok(
  $$insert into public.projects (
      title, plain_english_summary, technical_abstract, field_id, language_code
    ) values (
      'Bad language',
      'Summary',
      'Abstract',
      (select id from public.taxonomy_nodes where slug = 'environmental-science'),
      'eng'
    )$$,
  '23514',
  NULL::text,
  'language_code must be a two-letter ISO 639-1 code'
);

select lives_ok(
  $$insert into public.projects (
      title, plain_english_summary, technical_abstract, field_id, language_code, license
    ) values (
      'Rio verde estudo',
      'Resumo de campo em portugues para bacia fluvial.',
      'Dados de vazao mensal com quokkaportuguese.',
      (select id from public.taxonomy_nodes where slug = 'environmental-science'),
      'PT',
      'cc0-1.0'
    )$$,
  'a draft can choose a language code and license before publishing'
);

select is(
  (select language_code from public.projects where title = 'Rio verde estudo'),
  'pt',
  'language_code is normalized to lowercase'
);

select lives_ok(
  $$update public.projects
       set status = 'active'
     where title = 'Rio verde estudo'$$,
  'a draft with a license can publish'
);

select ok(
  (select published_at is not null from public.projects where title = 'Rio verde estudo'),
  'publishing stamps published_at automatically'
);

select throws_ok(
  $$update public.projects
       set license = 'cc-by-4.0'
     where title = 'Rio verde estudo'$$,
  'P0001',
  'license cannot be changed after publishing',
  'license is immutable after publishing'
);

select throws_ok(
  $$update public.projects
       set language_code = 'en'
     where title = 'Rio verde estudo'$$,
  'P0001',
  'language cannot be changed after publishing',
  'language_code is immutable after publishing'
);

-- 2. lfs_objects verified hardening and object_blobs isolation.
select throws_ok(
  $$insert into public.lfs_objects (oid, project_id, size_bytes, verified)
    values (repeat('8', 64), 'e5555555-5555-4555-8555-555555555555', 100, true)$$,
  '42501',
  NULL::text,
  'project lead cannot supply verified when inserting lfs_objects'
);

select lives_ok(
  $$insert into public.lfs_objects (oid, project_id, size_bytes)
    values (repeat('8', 64), 'e5555555-5555-4555-8555-555555555555', 100)$$,
  'project lead can insert an unverified lfs_objects pointer'
);

select is(
  (
    select verified
      from public.lfs_objects
     where project_id = 'e5555555-5555-4555-8555-555555555555'
       and oid = repeat('8', 64)
  ),
  false,
  'client-inserted lfs_objects default to verified = false'
);

select throws_ok(
  $$select oid from public.object_blobs$$,
  '42501',
  NULL::text,
  'authenticated users cannot read object_blobs'
);

-- Unrelated user cannot insert into lfs_objects even without verified.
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
  $$insert into public.lfs_objects (oid, project_id, size_bytes)
    values (repeat('9', 64), 'e5555555-5555-4555-8555-555555555555', 50)$$,
  '42501',
  NULL::text,
  'an unrelated person cannot insert lfs_objects without verified either'
);

-- 3. Service role populates object_blobs, uploads, and published_artifacts.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

insert into public.object_blobs (oid, size_bytes, storage_key, verified, verified_at)
values (
  repeat('a', 64),
  2048,
  'blobs/sha256/aa/aa/' || repeat('a', 64),
  true,
  now()
);

insert into public.uploads (
  id, project_id, declared_by, sha256, declared_size, observed_size, path, kind, status, expires_at
) values (
  'f8888888-8888-4888-8888-888888888801',
  'e5555555-5555-4555-8555-555555555555',
  'a1111111-1111-4111-8111-111111111111',
  repeat('a', 64),
  2048,
  2048,
  'data/river-2026.csv',
  'dataset',
  'verified',
  now() + interval '15 minutes'
);

select throws_ok(
  $$insert into public.published_artifacts (
      project_id, commit_hash, path, oid, size_bytes, kind, license
    ) values (
      'e5555555-5555-4555-8555-555555555555',
      repeat('1', 64),
      '../escape.csv',
      repeat('a', 64),
      2048,
      'dataset',
      'cc-by-4.0'
    )$$,
  'P0001',
  'artifact path must be a safe relative path',
  'published_artifacts rejects path traversal'
);

select throws_ok(
  $$insert into public.published_artifacts (
      project_id, commit_hash, path, oid, size_bytes, kind, license
    ) values (
      'e5555555-5555-4555-8555-555555555555',
      repeat('2', 64),
      'data/wrong-commit.csv',
      repeat('a', 64),
      2048,
      'dataset',
      'cc-by-4.0'
    )$$,
  'P0001',
  'commit does not belong to the project',
  'published_artifacts rejects a commit hash belonging to another project'
);

insert into public.published_artifacts (
  id, project_id, commit_hash, path, oid, size_bytes, declared_mime, kind, license, language_code
) values
  (
    'f7777777-7777-4777-8777-777777777701',
    'e5555555-5555-4555-8555-555555555555',
    repeat('1', 64),
    'data/river-2026.csv',
    repeat('a', 64),
    2048,
    'text/csv',
    'dataset',
    'cc-by-4.0',
    'en'
  ),
  (
    'f7777777-7777-4777-8777-777777777702',
    'd4444444-4444-4444-8444-444444444444',
    repeat('2', 64),
    'manuscript.md',
    repeat('a', 64),
    2048,
    'text/markdown',
    'manuscript',
    'cc-by-4.0',
    'en'
  );

-- 4. Visibility checks for uploads, published_artifacts, and language search.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select is(
  (select count(*)::int from public.published_artifacts),
  1,
  'anonymous visitors see listed artifacts and not draft artifacts'
);

select is(
  (select title from public.search_projects(filter_language_code := 'pt')),
  'Rio verde estudo',
  'language filter returns Portuguese listed projects'
);

select is(
  (select count(*)::int from public.search_projects(filter_language_code := 'en')
    where id = 'e5555555-5555-4555-8555-555555555555'),
  1,
  'language filter returns English listed projects'
);

select is(
  (select count(*)::int from public.search_projects()
    where title in ('Open river study', 'Rio verde estudo')),
  2,
  'omitting language filter returns both English and Portuguese projects'
);

-- Owner sees own uploads and draft artifacts; unrelated user sees zero uploads.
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
  (select count(*)::int from public.uploads),
  1,
  'project lead can read their own upload records'
);

select is(
  (select count(*)::int from public.published_artifacts),
  2,
  'project lead can read both listed and draft artifacts on their projects'
);

-- 5. Content reporting, deduplication, and 10-per-10-min rate limiting (as donor).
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
  (select count(*)::int from public.uploads),
  0,
  'unrelated user sees zero upload records'
);

select throws_ok(
  $$insert into public.content_reports (project_id, category, body)
    values (
      'd4444444-4444-4444-8444-444444444444',
      'spam',
      'Attempting to report a private draft project should fail.'
    )$$,
  '42501',
  NULL::text,
  'signed-in users cannot report private draft projects'
);

select throws_ok(
  $$insert into public.content_reports (project_id, artifact_id, category, body)
    values (
      'e5555555-5555-4555-8555-555555555555',
      'f7777777-7777-4777-8777-777777777702',
      'copyright',
      'Mismatch between project_id and artifact_id must be rejected.'
    )$$,
  'P0001',
  'artifact does not belong to the project',
  'content report rejects artifact from another project'
);

select lives_ok(
  $$insert into public.content_reports (project_id, artifact_id, category, body)
    values (
      'e5555555-5555-4555-8555-555555555555',
      'f7777777-7777-4777-8777-777777777701',
      'copyright',
      'This dataset appears to include third-party proprietary logs.'
    )$$,
  'any signed-in donor can submit a report on a listed artifact'
);

select throws_ok(
  $$insert into public.content_reports (project_id, artifact_id, category, body)
    values (
      'e5555555-5555-4555-8555-555555555555',
      'f7777777-7777-4777-8777-777777777701',
      'copyright',
      '  THIS dataset   appears to include third-party proprietary logs. '
    )$$,
  '23505',
  NULL::text,
  'duplicate reports with the same normalized body are blocked'
);

-- Fill the remaining 9 slots of the 10-report window, then verify the 11th fails.
select lives_ok(
  $$insert into public.content_reports (project_id, category, body)
    select 'e5555555-5555-4555-8555-555555555555',
           'other',
           'Distinct concern report number ' || g::text || ' for rate limit verification.'
      from generate_series(2, 10) as g$$,
  'up to 10 distinct reports within 10 minutes are accepted'
);

select throws_ok(
  $$insert into public.content_reports (project_id, category, body)
    values (
      'e5555555-5555-4555-8555-555555555555',
      'other',
      'Eleventh distinct concern report inside ten minutes should hit the rate limit.'
    )$$,
  'P0001',
  'too many reports submitted; please wait before reporting again',
  'the 11th report inside 10 minutes is rejected by the database rate limit'
);

select throws_ok(
  $$select public.apply_moderation_action(
      'e5555555-5555-4555-8555-555555555555',
      'takedown',
      'Non-moderator attempting takedown should be denied.',
      'f7777777-7777-4777-8777-777777777701'
    )$$,
  '42501',
  'moderator or admin role required',
  'a donor cannot call apply_moderation_action'
);

select is(
  (select count(*)::int from public.moderation_actions),
  0,
  'non-moderators cannot read moderation_actions'
);

-- 6. Moderator takedown, search exclusion, restore, halt, and unhalt.
reset role;
select set_config('request.jwt.claim.sub', 'd4444444-4444-4444-8444-000000000009', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"d4444444-4444-4444-8444-000000000009","role":"authenticated"}',
  true
);
set local role authenticated;

select is(
  (select count(*)::int from public.content_reports),
  10,
  'moderator can read submitted content_reports'
);

select ok(
  public.apply_moderation_action(
    'e5555555-5555-4555-8555-555555555555',
    'takedown',
    'Verified third-party copyright concern on uploaded CSV.',
    'f7777777-7777-4777-8777-777777777701',
    (
      select id from public.content_reports
       where artifact_id = 'f7777777-7777-4777-8777-777777777701'
       limit 1
    ),
    'Removed pending rights verification.'
  ) is not null,
  'moderator can take down an artifact atomically'
);

select is(
  (
    select takedown_state::text || '|' || coalesce(takedown_notice, '')
      from public.published_artifacts
     where id = 'f7777777-7777-4777-8777-777777777701'
  ),
  'taken_down|Removed pending rights verification.',
  'artifact enters taken_down state with public tombstone notice'
);

select is(
  (
    select status
      from public.content_reports
     where artifact_id = 'f7777777-7777-4777-8777-777777777701'
     limit 1
  ),
  'resolved',
  'linked report is marked resolved on takedown'
);

select is(
  (select all_artifacts_taken_down from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  true,
  'taking down the only artifact sets projects.all_artifacts_taken_down = true'
);

select is(
  (select count(*)::int from public.search_projects() where id = 'e5555555-5555-4555-8555-555555555555'),
  0,
  'search_projects omits a project whose artifacts are all taken down'
);

select is(
  (select count(*)::int from public.search_projects() where title = 'Rio verde estudo'),
  1,
  'search_projects still returns listed projects that have zero artifacts'
);

select ok(
  public.apply_moderation_action(
    'e5555555-5555-4555-8555-555555555555',
    'restore',
    'Author supplied license clearance for river gauge dataset.',
    'f7777777-7777-4777-8777-777777777701'
  ) is not null,
  'moderator can restore a taken-down artifact'
);

select is(
  (select all_artifacts_taken_down from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  false,
  'restoring an artifact clears all_artifacts_taken_down'
);

select is(
  (select count(*)::int from public.search_projects() where id = 'e5555555-5555-4555-8555-555555555555'),
  1,
  'restored project reappears in search_projects'
);

select ok(
  public.apply_moderation_action(
    'e5555555-5555-4555-8555-555555555555',
    'halt_project',
    'Project halted pending ethics review.'
  ) is not null,
  'moderator can halt a project'
);

-- Project lead cannot un-halt their own halted project.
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
  $$update public.projects
       set status = 'active'
     where id = 'e5555555-5555-4555-8555-555555555555'$$,
  'P0001',
  'that status is set by Stoa, not by the project lead',
  'project lead cannot unhalt a halted project'
);

-- Moderator unhalts the project back to active.
reset role;
select set_config('request.jwt.claim.sub', 'd4444444-4444-4444-8444-000000000009', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"d4444444-4444-4444-8444-000000000009","role":"authenticated"}',
  true
);
set local role authenticated;

select ok(
  public.apply_moderation_action(
    'e5555555-5555-4555-8555-555555555555',
    'unhalt_project',
    'Ethics review cleared; returning project to active.'
  ) is not null,
  'moderator can unhalt a halted project'
);

select is(
  (select status::text from public.projects where id = 'e5555555-5555-4555-8555-555555555555'),
  'active',
  'unhalting a published project returns it to active'
);

select is(
  (select count(*)::int from public.moderation_actions),
  4,
  'moderator sees all four append-only moderation_actions rows'
);

-- 7. moderation_actions is append-only for both service_role and table owner.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
set local role service_role;

select throws_ok(
  $$update public.moderation_actions set reason = 'rewritten history'$$,
  '42501',
  NULL::text,
  'service_role has no update privilege on moderation_actions'
);

select throws_ok(
  $$delete from public.moderation_actions$$,
  '42501',
  NULL::text,
  'service_role has no delete privilege on moderation_actions'
);

reset role;

select throws_ok(
  $$update public.moderation_actions set reason = 'rewritten history'$$,
  'P0001',
  'moderation_actions is append-only',
  'table owner cannot update moderation_actions (append-only trigger)'
);

select throws_ok(
  $$delete from public.moderation_actions$$,
  'P0001',
  'moderation_actions is append-only',
  'table owner cannot delete moderation_actions (append-only trigger)'
);

select * from finish();

rollback;
