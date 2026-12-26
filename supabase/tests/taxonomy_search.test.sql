-- supabase/tests/taxonomy_search.test.sql
-- Taxonomy shape, legacy label migration, admin-only writes, and search visibility.
-- Drafts and halted projects must not appear in porch search.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

select no_plan();

select is(
  (select count(*)::int from public.taxonomy_nodes where level = 'field' and scheme = 'openalex'),
  26,
  'OpenAlex contributes 26 fields'
);

select is(
  (select count(*)::int from public.taxonomy_nodes where level = 'field' and scheme = 'stoa'),
  2,
  'Stoa adds grassroots discovery and other'
);

select is(
  (select count(*)::int from public.taxonomy_nodes where level = 'subfield'),
  252,
  'OpenAlex contributes 252 subfields'
);

select is(
  (select count(*)::int from public.taxonomy_nodes where level = 'topic'),
  0,
  'topics are allowed by the schema and not seeded yet'
);

select is(
  md5((select string_agg(slug, E'\n' order by slug) from public.taxonomy_nodes)),
  'bfa8423d850528a06e2ca680c9f9d804',
  'seeded slugs match the OpenAlex snapshot plus the two Stoa fields'
);

select ok(
  not exists (
    select 1
      from public.taxonomy_nodes as child
      left join public.taxonomy_nodes as parent on parent.id = child.parent_id
     where child.level = 'subfield'
       and (parent.id is null or parent.level <> 'field')
  ),
  'every subfield belongs to a field'
);

select is(
  (
    select parent.slug
      from public.taxonomy_nodes as child
      join public.taxonomy_nodes as parent on parent.id = child.parent_id
     where child.slug = 'artificial-intelligence'
  ),
  'computer-science',
  'artificial intelligence stays under computer science'
);

select is(
  (
    select parent.slug
      from public.taxonomy_nodes as child
      join public.taxonomy_nodes as parent on parent.id = child.parent_id
     where child.slug = 'linguistics-and-language'
  ),
  'social-sciences',
  'linguistics and language stays under social sciences'
);

select ok(
  not exists (
    select 1
      from (
        values
          ('Field studies', 'environmental-science'),
          ('  Computational models', 'computer-science'),
          ('Clinical Studies', 'medicine'),
          ('Materials', 'materials-science'),
          ('Earth systems', 'earth-and-planetary-sciences'),
          ('Social research', 'social-sciences'),
          ('Grassroots discovery', 'grassroots-discovery'),
          ('Other', 'other'),
          ('', 'other'),
          ('   ', 'other'),
          ('computer-science', 'computer-science'),
          ('Not a real field', 'other')
      ) as sample(label, expected)
     where public.legacy_discipline_field_slug(sample.label) is distinct from sample.expected
        or not exists (
          select 1
            from public.taxonomy_nodes as nodes
           where nodes.slug = sample.expected
             and nodes.level = 'field'
        )
  ),
  'legacy discipline labels map onto real field slugs'
);

select ok(
  not has_function_privilege('anon', 'public.legacy_discipline_field_slug(text)', 'execute')
  and not has_function_privilege('authenticated', 'public.legacy_discipline_field_slug(text)', 'execute'),
  'the legacy label map is not a public API'
);

select hasnt_column('public', 'projects', 'discipline', 'projects do not store a discipline label');
select has_column('public', 'projects', 'field_id', 'projects store a field id');
select col_not_null('public', 'projects', 'field_id', 'every project has a field');
select has_index('public', 'projects', 'projects_field_id_idx', 'field references are indexed');
select has_index('public', 'projects', 'projects_subfield_id_idx', 'subfield references are indexed');
select has_index('public', 'projects', 'projects_search_vector_idx', 'listed projects have a search index');
select has_index('public', 'taxonomy_nodes', 'taxonomy_nodes_parent_id_idx', 'taxonomy parents are indexed');

select is(
  (
    select am.amname
      from pg_class as idx
      join pg_am as am on am.oid = idx.relam
     where idx.relname = 'projects_search_vector_idx'
  ),
  'gin',
  'project search uses a gin index'
);

select ok(
  (
    select not p.prosecdef
       and exists (
         select 1
           from unnest(coalesce(p.proconfig, array[]::text[])) as cfg
          where cfg ~ '^search_path=("")?$'
       )
      from pg_proc as p
      join pg_namespace as n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'search_projects'
  ),
  'search runs as the caller with an empty search path'
);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
  confirmation_token, email_change, email_change_token_new, recovery_token
) values
  (
    '00000000-0000-0000-0000-000000000000',
    'aa111111-1111-4111-8111-111111111111',
    'authenticated', 'authenticated', 'taxonomy-owner@stoa.test', 'not-a-real-secret', now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Taxonomy Owner"}'::jsonb,
    now(), now(), '', '', '', ''
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    'aa222222-2222-4222-8222-222222222222',
    'authenticated', 'authenticated', 'taxonomy-admin@stoa.test', 'not-a-real-secret', now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Taxonomy Admin"}'::jsonb,
    now(), now(), '', '', '', ''
  ),
  (
    '00000000-0000-0000-0000-000000000000',
    'aa333333-3333-4333-8333-333333333333',
    'authenticated', 'authenticated', 'taxonomy-moderator@stoa.test', 'not-a-real-secret', now(),
    '{"provider":"email","providers":["email"]}'::jsonb, '{"full_name":"Taxonomy Moderator"}'::jsonb,
    now(), now(), '', '', '', ''
  );

update public.users set role = 'admin' where id = 'aa222222-2222-4222-8222-222222222222';
update public.users set role = 'moderator' where id = 'aa333333-3333-4333-8333-333333333333';

select set_config('request.jwt.claim.sub', 'aa111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"aa111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);

insert into public.projects (
  id, title, plain_english_summary, technical_abstract, field_id, subfield_id
) values
  (
    'aa444444-4444-4444-8444-444444444401',
    'quokkadraft hidden notes',
    'A draft summary.',
    'A draft abstract.',
    (select id from public.taxonomy_nodes where slug = 'environmental-science'),
    null
  ),
  (
    'aa444444-4444-4444-8444-444444444402',
    'quokkahalted closed notes',
    'A halted summary.',
    'A halted abstract.',
    (select id from public.taxonomy_nodes where slug = 'environmental-science'),
    null
  ),
  (
    'aa444444-4444-4444-8444-444444444403',
    'quokkarank title study',
    'Older computer science summary.',
    'No shared token here.',
    (select id from public.taxonomy_nodes where slug = 'computer-science'),
    (select id from public.taxonomy_nodes where slug = 'artificial-intelligence')
  ),
  (
    'aa444444-4444-4444-8444-444444444404',
    'Gauge notes',
    'Newer medicine summary.',
    'The abstract mentions quokkarank once.',
    (select id from public.taxonomy_nodes where slug = 'medicine'),
    (select id from public.taxonomy_nodes where slug = 'surgery')
  ),
  (
    'aa444444-4444-4444-8444-444444444405',
    'quokkapaused river watch',
    'A paused summary.',
    'A paused abstract.',
    (select id from public.taxonomy_nodes where slug = 'computer-science'),
    null
  ),
  (
    'aa444444-4444-4444-8444-444444444406',
    'quokkacompleted field season',
    'A completed summary.',
    'A completed abstract.',
    (select id from public.taxonomy_nodes where slug = 'environmental-science'),
    null
  );

select set_config('request.jwt.claim.role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);

update public.projects
   set status = 'halted', created_at = '2026-04-05T00:00:00Z'
 where id = 'aa444444-4444-4444-8444-444444444402';
update public.projects
   set status = 'active', license = 'cc-by-4.0', created_at = '2026-04-01T00:00:00Z'
 where id = 'aa444444-4444-4444-8444-444444444403';
update public.projects
   set status = 'active', license = 'cc-by-4.0', created_at = '2026-04-04T00:00:00Z'
 where id = 'aa444444-4444-4444-8444-444444444404';
update public.projects
   set status = 'paused', license = 'cc-by-4.0', created_at = '2026-04-03T00:00:00Z'
 where id = 'aa444444-4444-4444-8444-444444444405';
update public.projects
   set status = 'completed', license = 'cc0-1.0', created_at = '2026-04-02T00:00:00Z'
 where id = 'aa444444-4444-4444-8444-444444444406';
update public.projects
   set created_at = '2026-04-06T00:00:00Z'
 where id = 'aa444444-4444-4444-8444-444444444401';

select ok(
  (select search_vector is null from public.projects where id = 'aa444444-4444-4444-8444-444444444401'),
  'a draft is not in the search index'
);
select ok(
  (select search_vector is null from public.projects where id = 'aa444444-4444-4444-8444-444444444402'),
  'a halted project is not in the search index'
);
select ok(
  (select search_vector is not null from public.projects where id = 'aa444444-4444-4444-8444-444444444403'),
  'a listed project is in the search index'
);

select set_config('request.jwt.claim.sub', 'aa111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"aa111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);

select throws_ok(
  $$insert into public.projects (title, plain_english_summary, technical_abstract, field_id, subfield_id)
    values (
      'Mismatched pair',
      'plain',
      'technical',
      (select id from public.taxonomy_nodes where slug = 'computer-science'),
      (select id from public.taxonomy_nodes where slug = 'surgery')
    )$$,
  'P0001',
  'subfield must belong to the field',
  'a subfield from another field is rejected'
);

select throws_ok(
  $$insert into public.projects (title, plain_english_summary, technical_abstract, field_id)
    values (
      'Subfield as field',
      'plain',
      'technical',
      (select id from public.taxonomy_nodes where slug = 'surgery')
    )$$,
  'P0001',
  'field must be a field',
  'a project cannot store a subfield in the field column'
);

reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select ok(
  exists (select 1 from public.taxonomy_nodes where slug = 'medicine'),
  'anonymous visitors can read the taxonomy'
);

select is(
  (select count(*)::int from public.search_projects('quokkadraft')),
  0,
  'search does not return an unlisted draft'
);
select is(
  (select count(*)::int from public.search_projects('quokkahalted')),
  0,
  'search does not return a halted project'
);
select is(
  (select id from public.search_projects('quokkapaused')),
  'aa444444-4444-4444-8444-444444444405'::uuid,
  'search returns a paused listed project'
);
select is(
  (select id from public.search_projects('quokkacompleted')),
  'aa444444-4444-4444-8444-444444444406'::uuid,
  'search returns a completed listed project'
);
select is(
  (select id from public.search_projects('quokkarank', page_size := 1)),
  'aa444444-4444-4444-8444-444444444403'::uuid,
  'a title match outranks a newer abstract match'
);
select is(
  (select id from public.search_projects('quokkarank', 'computer-science')),
  'aa444444-4444-4444-8444-444444444403'::uuid,
  'field filter keeps the computer science project'
);
select is(
  (select count(*)::int from public.search_projects('quokkarank', 'medicine')),
  1,
  'field filter keeps the medicine project'
);
select is(
  (select id from public.search_projects('quokkarank', 'medicine', 'surgery')),
  'aa444444-4444-4444-8444-444444444404'::uuid,
  'subfield filter keeps surgery'
);
select is(
  (select count(*)::int from public.search_projects('quokkarank', 'computer-science', 'surgery')),
  0,
  'a subfield from another field does not match'
);
select is(
  (select count(*)::int from public.search_projects('quokkarank', null, null, 'halted')),
  0,
  'a halted status filter returns nothing'
);
select is(
  (select count(*)::int from public.search_projects('quokkarank', null, null, 'draft')),
  0,
  'a draft status filter returns nothing'
);
select is(
  (select count(*)::int from public.search_projects(null, 'Field studies')),
  0,
  'a label is not a field slug and matches nothing'
);
select lives_ok(
  $$select count(*) from public.search_projects(repeat('a', 500))$$,
  'a long query is clamped instead of rejected'
);
select lives_ok(
  $$select count(*) from public.search_projects('quokka''); drop table public.projects; --')$$,
  'search text is a bound parameter'
);
select is(
  (select count(*)::int from public.search_projects(page_size := 0)),
  1,
  'page size below 1 still returns a single row'
);
select is(
  (select count(*)::int from public.search_projects(page_size := 1000)),
  4,
  'page size above 50 still returns only the listed projects'
);
select is(
  (select id from public.search_projects(page_size := 1)),
  'aa444444-4444-4444-8444-444444444404'::uuid,
  'the first page is the newest listed project'
);
select is(
  (
    select id
      from public.search_projects(
        page_size := 1,
        page_rank := (select hit_rank from public.search_projects(page_size := 1)),
        page_before := (select created_at from public.search_projects(page_size := 1)),
        page_before_id := (select id from public.search_projects(page_size := 1))
      )
  ),
  'aa444444-4444-4444-8444-444444444405'::uuid,
  'the next page follows the keyset cursor'
);
select is(
  (select owner_name from public.search_projects('quokkapaused')),
  'Taxonomy Owner',
  'search can show the public lead name'
);

select throws_ok(
  $$insert into public.taxonomy_nodes (slug, level, scheme, external_id)
    values ('smuggled-field', 'field', 'stoa', 'stoa/smuggled-field')$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot add a field'
);

reset role;
select set_config('request.jwt.claim.sub', 'aa333333-3333-4333-8333-333333333333', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"aa333333-3333-4333-8333-333333333333","role":"authenticated"}',
  true
);
set local role authenticated;

select throws_ok(
  $$insert into public.taxonomy_nodes (slug, level, scheme, external_id)
    values ('moderator-field', 'field', 'stoa', 'stoa/moderator-field')$$,
  '42501',
  NULL::text,
  'a moderator cannot add a field'
);
select lives_ok(
  $$update public.taxonomy_nodes set sort_order = 999 where slug = 'medicine'$$,
  'a moderator update matches no taxonomy row'
);
select is(
  (select sort_order from public.taxonomy_nodes where slug = 'medicine'),
  19,
  'a moderator cannot reorder a field'
);

reset role;
select set_config('request.jwt.claim.sub', 'aa111111-1111-4111-8111-111111111111', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"aa111111-1111-4111-8111-111111111111","role":"authenticated"}',
  true
);
set local role authenticated;

select is(
  (select count(*)::int from public.search_projects('quokkadraft')),
  0,
  'the project lead does not find their draft through porch search'
);

reset role;
select set_config('request.jwt.claim.sub', 'aa222222-2222-4222-8222-222222222222', true);
select set_config('request.jwt.claim.role', 'authenticated', true);
select set_config(
  'request.jwt.claims',
  '{"sub":"aa222222-2222-4222-8222-222222222222","role":"authenticated"}',
  true
);
set local role authenticated;

select lives_ok(
  $$insert into public.taxonomy_nodes (slug, parent_id, level, scheme, external_id, sort_order)
    values (
      'sample-topic',
      (select id from public.taxonomy_nodes where slug = 'artificial-intelligence'),
      'topic',
      'openalex',
      'topics/sample',
      0
    )$$,
  'an admin can add a topic under a subfield'
);
select ok(
  exists (select 1 from public.taxonomy_nodes where slug = 'sample-topic' and level = 'topic'),
  'the new topic is readable'
);
select throws_ok(
  $$update public.taxonomy_nodes set slug = 'renamed-topic' where slug = 'sample-topic'$$,
  'P0001',
  'taxonomy identity is stable',
  'an admin cannot rename a taxonomy slug'
);

select * from finish();

rollback;
