-- supabase/tests/summary_translations.test.sql
-- Row level security and trigger checks for public.project_summary_translations.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

select no_plan();

\ir fixtures/rls_fixture.inc

-- 1. Project lead can insert a clearly labeled translation on their listed and draft projects.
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
  $$insert into public.project_summary_translations (
      project_id, target_language, source_sha256, translated_summary, is_machine_translated, provider_label
    ) values (
      'e5555555-5555-4555-8555-555555555555',
      'ES',
      repeat('a', 64),
      'Con que frecuencia el rio supera sus orillas.',
      true,
      'Automated translation'
    )$$,
  'project lead can save a Spanish machine-translated summary for a listed project'
);

select is(
  (
    select source_language || ':' || target_language
      from public.project_summary_translations
     where project_id = 'e5555555-5555-4555-8555-555555555555'
       and target_language = 'es'
  ),
  'en:es',
  'trigger normalizes target_language and populates source_language from parent project'
);

select throws_ok(
  $$insert into public.project_summary_translations (
      project_id, target_language, source_sha256, translated_summary
    ) values (
      'e5555555-5555-4555-8555-555555555555',
      'en',
      repeat('a', 64),
      'Same language should fail'
    )$$,
  'P0001',
  'target_language must differ from the project primary language',
  'rejects translations matching the project primary language'
);

select lives_ok(
  $$insert into public.project_summary_translations (
      project_id, target_language, source_sha256, translated_summary
    ) values (
      'd4444444-4444-4444-8444-444444444444',
      'fr',
      repeat('b', 64),
      'Un brouillon pas encore publie.'
    )$$,
  'project lead can save a translation for their own draft project'
);

-- 2. Anonymous visitor sees listed project translations but never draft project translations.
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select is(
  (select count(*) from public.project_summary_translations where project_id = 'e5555555-5555-4555-8555-555555555555'),
  1::bigint,
  'anon can read summary translations on listed projects'
);

select is(
  (select count(*) from public.project_summary_translations where project_id = 'd4444444-4444-4444-8444-444444444444'),
  0::bigint,
  'anon cannot read summary translations on draft projects'
);

-- 3. Unrelated signed-in user cannot read draft translations or modify another project's translations.
reset role;
select set_config('request.jwt.claim.sub', 'b2222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"b2222222-2222-4222-8222-222222222222","role":"authenticated"}',
  true
);
set local role authenticated;

select is(
  (select count(*) from public.project_summary_translations where project_id = 'd4444444-4444-4444-8444-444444444444'),
  0::bigint,
  'unrelated user cannot see draft project translations'
);

select throws_ok(
  $$insert into public.project_summary_translations (
      project_id, target_language, source_sha256, translated_summary
    ) values (
      'e5555555-5555-4555-8555-555555555555',
      'fr',
      repeat('a', 64),
      'Unauthorized translation'
    )$$,
  '42501',
  NULL::text,
  'unrelated user cannot insert summary translations for another owner'
);

update public.project_summary_translations
   set translated_summary = 'Tampered text'
 where project_id = 'e5555555-5555-4555-8555-555555555555'
   and target_language = 'es';

select is(
  (
    select translated_summary
      from public.project_summary_translations
     where project_id = 'e5555555-5555-4555-8555-555555555555'
       and target_language = 'es'
  ),
  'Con que frecuencia el rio supera sus orillas.',
  'unrelated user update affects zero rows'
);

-- 4. Project lead can update and delete their translation, but not after a project is halted.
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
  $$update public.project_summary_translations
       set translated_summary = 'Resumen actualizado en espanol.'
     where project_id = 'e5555555-5555-4555-8555-555555555555'
       and target_language = 'es'$$,
  'project lead can update their summary translation'
);

select lives_ok(
  $$delete from public.project_summary_translations
     where project_id = 'd4444444-4444-4444-8444-444444444444'
       and target_language = 'fr'$$,
  'project lead can delete their draft summary translation'
);

reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
update public.projects
   set status = 'halted'
 where id = 'e5555555-5555-4555-8555-555555555555';

select set_config('request.jwt.claim.sub', 'a1111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"a1111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);
set local role authenticated;

select throws_ok(
  $$insert into public.project_summary_translations (
      project_id, target_language, source_sha256, translated_summary
    ) values (
      'e5555555-5555-4555-8555-555555555555',
      'fr',
      repeat('a', 64),
      'Blocked on halted project'
    )$$,
  'P0001',
  'translations cannot be modified on a halted project',
  'halted project blocks new summary translations'
);

select * from finish();

rollback;
