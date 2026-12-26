-- supabase/tests/rls_access.test.sql
-- Anonymous reads and writes for profiles, projects, revisions, reviews, and check-ins.
-- Profiles are public.users, manuscripts are public.projects, revisions are public.commits.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

grant usage on schema extensions to anon, authenticated, service_role;
grant execute on all functions in schema extensions to anon, authenticated, service_role;

select no_plan();

\ir fixtures/rls_fixture.inc

select ok(
  (
    select count(*) = 22
       and count(*) filter (
         where c.relname in (
           'activity_heartbeats',
           'commits',
           'content_reports',
           'donations',
           'field_pool_cycles',
           'field_pool_gifts',
           'field_pool_votes',
           'lfs_objects',
           'moderation_actions',
           'object_blobs',
           'osf_files',
           'payouts',
           'project_contributors',
           'project_summary_translations',
           'projects',
           'published_artifacts',
           'review_threads',
           'stripe_events',
           'taxonomy_nodes',
           'tranches',
           'uploads',
           'users'
         )
       ) = 22
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relkind = 'r'
  ),
  'the penetration suite names every public table'
);

select ok(
  (
    select coalesce(bool_and(c.relrowsecurity and c.relforcerowsecurity), false)
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relkind = 'r'
  ),
  'every public table forces row level security'
);

select ok(
  (
    select count(*) = 6
       and count(*) filter (
         where p.proname in (
           'field_pool_public_donors',
           'field_pool_standings',
           'field_pool_summary',
           'project_escrow_balance',
           'project_public_donors',
           'search_projects'
         )
       ) = 6
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and has_function_privilege('anon', p.oid, 'execute')
  ),
  'anonymous visitors can only call the public balance, supporter, and search readers'
);

select ok(
  (
    select count(*) = 11
       and count(*) filter (
         where p.proname in (
           'apply_moderation_action',
           'field_pool_public_donors',
           'field_pool_standings',
           'field_pool_summary',
           'fork_project',
           'has_required_mfa',
           'project_escrow_balance',
           'project_public_donors',
           'search_projects',
           'search_researchers',
           'sync_my_orcid'
         )
       ) = 11
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and has_function_privilege('authenticated', p.oid, 'execute')
  ),
  'signed-in people cannot call service functions'
);

select ok(
  not has_column_privilege('anon', 'public.users', 'stripe_connect_account_id', 'SELECT')
  and not has_column_privilege('authenticated', 'public.users', 'stripe_connect_account_id', 'SELECT')
  and not has_column_privilege('anon', 'public.activity_heartbeats', 'token_hash', 'SELECT')
  and not has_column_privilege('authenticated', 'public.activity_heartbeats', 'token_hash', 'SELECT')
  and not has_column_privilege('authenticated', 'public.activity_heartbeats', 'signature', 'SELECT')
  and not has_column_privilege('authenticated', 'public.activity_heartbeats', 'nonce', 'SELECT')
  and not has_column_privilege('anon', 'public.tranches', 'nonce', 'SELECT')
  and not has_column_privilege('authenticated', 'public.tranches', 'nonce', 'SELECT')
  and not has_column_privilege('authenticated', 'public.tranches', 'tx_hash', 'SELECT')
  and not has_column_privilege('authenticated', 'public.payouts', 'stripe_payout_id', 'SELECT')
  and not has_column_privilege('authenticated', 'public.payouts', 'stripe_event_id', 'SELECT')
  and not has_table_privilege('anon', 'public.stripe_events', 'SELECT')
  and not has_table_privilege('authenticated', 'public.stripe_events', 'SELECT')
  and not has_table_privilege('authenticated', 'public.stripe_events', 'INSERT')
  and not has_table_privilege('anon', 'public.donations', 'SELECT')
  and not has_table_privilege('authenticated', 'public.donations', 'INSERT')
  and not has_table_privilege('authenticated', 'public.donations', 'UPDATE')
  and not has_table_privilege('anon', 'public.object_blobs', 'SELECT')
  and not has_table_privilege('authenticated', 'public.object_blobs', 'SELECT')
  and not has_table_privilege('authenticated', 'public.object_blobs', 'INSERT')
  and not has_column_privilege('authenticated', 'public.lfs_objects', 'verified', 'INSERT')
  and not has_table_privilege('anon', 'public.uploads', 'SELECT')
  and not has_table_privilege('authenticated', 'public.uploads', 'INSERT')
  and not has_table_privilege('authenticated', 'public.published_artifacts', 'INSERT')
  and not has_table_privilege('authenticated', 'public.published_artifacts', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.content_reports', 'report_hash', 'SELECT')
  and not has_table_privilege('anon', 'public.content_reports', 'SELECT')
  and not has_table_privilege('anon', 'public.content_reports', 'INSERT')
  and not has_table_privilege('anon', 'public.moderation_actions', 'SELECT')
  and not has_table_privilege('authenticated', 'public.moderation_actions', 'INSERT')
  and not has_table_privilege('authenticated', 'public.moderation_actions', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.moderation_actions', 'DELETE')
  and not has_table_privilege('anon', 'public.field_pool_gifts', 'SELECT')
  and not has_table_privilege('authenticated', 'public.field_pool_gifts', 'INSERT')
  and not has_column_privilege('authenticated', 'public.field_pool_gifts', 'tx_hash', 'SELECT')
  and not has_column_privilege('authenticated', 'public.field_pool_gifts', 'onramp_reference', 'SELECT')
  and not has_table_privilege('authenticated', 'public.field_pool_cycles', 'INSERT')
  and not has_table_privilege('authenticated', 'public.field_pool_cycles', 'UPDATE')
  and not has_table_privilege('anon', 'public.field_pool_votes', 'SELECT')
  and not has_table_privilege('anon', 'public.field_pool_votes', 'INSERT')
  and not has_table_privilege('anon', 'public.project_contributors', 'INSERT'),
  'browser roles lack secret columns and service-only tables'
);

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
  'anonymous visitors can read a listed project'
);
select ok(
  not exists (
    select 1 from public.projects where id = 'd4444444-4444-4444-8444-444444444444'
  ),
  'anonymous visitors cannot read a draft'
);
select ok(
  not exists (
    select 1 from public.commits where commit_hash = repeat('2', 64)
  ),
  'anonymous visitors cannot read a draft revision'
);
select ok(
  exists (
    select 1 from public.commits where commit_hash = repeat('1', 64)
  ),
  'anonymous visitors can read a listed revision'
);
select ok(
  not exists (
    select 1 from public.lfs_objects where oid = repeat('4', 64)
  ),
  'anonymous visitors cannot read a draft dataset pointer'
);
select ok(
  exists (
    select 1
      from public.review_threads
     where id = 'a7777777-7777-4777-8777-777777777777'
  ),
  'anonymous visitors can read a public review'
);
select ok(
  not exists (
    select 1 from public.osf_files where id = 'e2222222-2222-4222-8222-222222222226'
  ),
  'anonymous visitors cannot read draft OSF file names'
);
select is(
  (select count(*)::int from public.activity_heartbeats),
  2,
  'anonymous visitors see listed check-ins and not superseded or draft rows'
);
select ok(
  exists (
    select 1 from public.tranches where id = 'f1111111-1111-4111-8111-111111111117'
  )
  and not exists (
    select 1 from public.tranches where id = 'f2222222-2222-4222-8222-222222222228'
  ),
  'anonymous visitors see a listed release and not a draft release'
);
select ok(
  public.project_escrow_balance('d4444444-4444-4444-8444-444444444444') is null,
  'anonymous visitors cannot read a draft escrow balance'
);
select ok(
  public.project_escrow_balance('e5555555-5555-4555-8555-555555555555') = 40,
  'anonymous visitors can read a listed escrow balance'
);

select throws_ok(
  $$select stripe_connect_account_id from public.users$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot read payout account ids'
);
select throws_ok(
  $$insert into public.users (id, full_name) values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'x')$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot insert a profile'
);
select throws_ok(
  $$update public.users set full_name = 'taken' where id = 'a1111111-1111-4111-8111-111111111111'$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot rename a profile'
);
select throws_ok(
  $$insert into public.projects (title, plain_english_summary, technical_abstract, field_id)
    values (
      'Stolen',
      'plain',
      'technical',
      (select id from public.taxonomy_nodes where slug = 'environmental-science')
    )$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot create a project'
);
select throws_ok(
  $$update public.projects set title = 'taken' where id = 'e5555555-5555-4555-8555-555555555555'$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot edit a project'
);
select throws_ok(
  $$delete from public.projects where id = 'e5555555-5555-4555-8555-555555555555'$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot delete a project'
);
select throws_ok(
  $$insert into public.commits (project_id, commit_hash, summary)
    values ('e5555555-5555-4555-8555-555555555555', repeat('7', 64), 'nope')$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot add a revision'
);
select throws_ok(
  $$insert into public.review_threads (project_id, commit_hash, category, body)
    values ('e5555555-5555-4555-8555-555555555555', repeat('1', 64), 'question', 'nope')$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot post a review'
);
select throws_ok(
  $$select token_hash from public.activity_heartbeats$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot read heartbeat token hashes'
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
  'anonymous visitors cannot insert a heartbeat'
);
select throws_ok(
  $$select id from public.donations$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot read gifts'
);
select throws_ok(
  $$insert into public.donations (project_id, amount_usd)
    values ('e5555555-5555-4555-8555-555555555555', 10)$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot insert a gift'
);
select throws_ok(
  $$select nonce from public.tranches$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot read release nonces'
);
select throws_ok(
  $$insert into public.tranches (project_id, commit_hash, amount_usdc_base, nonce)
    values ('e5555555-5555-4555-8555-555555555555', repeat('9', 64), 1, 9)$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot insert a release'
);
select throws_ok(
  $$select id from public.payouts$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot read bank transfers'
);
select throws_ok(
  $$select id from public.stripe_events$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot read the event ledger'
);
select throws_ok(
  $$insert into public.stripe_events (id, event_type) values ('evt_anon', 'payout.paid')$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot write the event ledger'
);
select throws_ok(
  $$select public.sync_my_orcid()$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot call the profile rpc'
);
select throws_ok(
  $$select public.apply_test_payout_event('evt_anon_pay', 'payout.paid', 'f3333333-3333-4333-8333-333333333339', 'po_test_fixture', 'paid')$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot apply a payout event'
);

select * from finish();

rollback;
