-- supabase/tests/advisor_fixes.test.sql
-- Catalog checks for the advisor migration: policy shape, foreign-key indexes,
-- and the escrow balance grants. Row behavior stays in the other pgTAP files.

begin;

create extension if not exists pgtap with schema extensions;
set search_path to public, extensions;

select no_plan();

select is(
  (
    select string_agg(
             format('%s %s %s', policy_name, command, roles),
             E'\n'
             order by policy_name
           )
      from (
        select (c.relname || '.' || pol.polname) collate "C" as policy_name,
               (pol.polcmd::text) collate "C" as command,
               coalesce((
                 select string_agg(r.rolname::text, ',' order by r.rolname::text)
                   from pg_roles r
                  where r.oid = any (pol.polroles)
               ), '') collate "C" as roles
          from pg_policy pol
          join pg_class c on c.oid = pol.polrelid
          join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public'
           and c.relkind = 'r'
      ) as actual
  ),
  $list$activity_heartbeats.activity_heartbeats_delete_mfa d authenticated
activity_heartbeats.activity_heartbeats_insert_mfa a authenticated
activity_heartbeats.activity_heartbeats_select r anon,authenticated
activity_heartbeats.activity_heartbeats_select_mfa r authenticated
activity_heartbeats.activity_heartbeats_update_mfa w authenticated
commits.commits_delete_mfa d authenticated
commits.commits_insert_mfa a authenticated
commits.commits_insert_own a authenticated
commits.commits_select r anon,authenticated
commits.commits_select_mfa r authenticated
commits.commits_update_mfa w authenticated
content_reports.content_reports_insert a authenticated
content_reports.content_reports_mfa_gate * authenticated
content_reports.content_reports_select r authenticated
donations.donations_mfa_gate * authenticated
donations.donations_select_involved r authenticated
donations.donations_update_own_name w authenticated
field_pool_cycles.field_pool_cycles_delete_mfa d authenticated
field_pool_cycles.field_pool_cycles_insert_mfa a authenticated
field_pool_cycles.field_pool_cycles_select r anon,authenticated
field_pool_cycles.field_pool_cycles_update_mfa w authenticated
field_pool_gifts.field_pool_gifts_mfa_gate * authenticated
field_pool_gifts.field_pool_gifts_select_own r authenticated
field_pool_gifts.field_pool_gifts_update_own_name w authenticated
field_pool_votes.field_pool_votes_delete_own d authenticated
field_pool_votes.field_pool_votes_insert_own a authenticated
field_pool_votes.field_pool_votes_mfa_gate * authenticated
field_pool_votes.field_pool_votes_select_own r authenticated
field_pool_votes.field_pool_votes_update_own w authenticated
lfs_objects.lfs_objects_delete_mfa d authenticated
lfs_objects.lfs_objects_insert_mfa a authenticated
lfs_objects.lfs_objects_insert_own a authenticated
lfs_objects.lfs_objects_select r anon,authenticated
lfs_objects.lfs_objects_select_mfa r authenticated
lfs_objects.lfs_objects_update_mfa w authenticated
moderation_actions.moderation_actions_mfa_gate * authenticated
moderation_actions.moderation_actions_select_staff r authenticated
osf_files.osf_files_delete_mfa d authenticated
osf_files.osf_files_delete_own d authenticated
osf_files.osf_files_insert_mfa a authenticated
osf_files.osf_files_insert_own a authenticated
osf_files.osf_files_select r anon,authenticated
osf_files.osf_files_select_mfa r authenticated
osf_files.osf_files_update_mfa w authenticated
osf_files.osf_files_update_own w authenticated
payouts.payouts_mfa_gate * authenticated
payouts.payouts_select_lead r authenticated
project_contributors.project_contributors_delete_involved d authenticated
project_contributors.project_contributors_delete_mfa d authenticated
project_contributors.project_contributors_insert_mfa a authenticated
project_contributors.project_contributors_insert_owner a authenticated
project_contributors.project_contributors_select r anon,authenticated
project_contributors.project_contributors_select_mfa r authenticated
project_contributors.project_contributors_update_involved w authenticated
project_contributors.project_contributors_update_mfa w authenticated
project_summary_translations.project_summary_translations_delete_mfa d authenticated
project_summary_translations.project_summary_translations_delete_owner d authenticated
project_summary_translations.project_summary_translations_insert_mfa a authenticated
project_summary_translations.project_summary_translations_insert_owner a authenticated
project_summary_translations.project_summary_translations_select r anon,authenticated
project_summary_translations.project_summary_translations_select_mfa r authenticated
project_summary_translations.project_summary_translations_update_mfa w authenticated
project_summary_translations.project_summary_translations_update_owner w authenticated
projects.projects_delete_mfa d authenticated
projects.projects_insert_mfa a authenticated
projects.projects_insert_own a authenticated
projects.projects_select r anon,authenticated
projects.projects_select_mfa r authenticated
projects.projects_update_mfa w authenticated
projects.projects_update_own w authenticated
published_artifacts.published_artifacts_delete_mfa d authenticated
published_artifacts.published_artifacts_insert_mfa a authenticated
published_artifacts.published_artifacts_select r anon,authenticated
published_artifacts.published_artifacts_update_mfa w authenticated
review_threads.review_threads_delete_mfa d authenticated
review_threads.review_threads_insert a authenticated
review_threads.review_threads_insert_mfa a authenticated
review_threads.review_threads_select r anon,authenticated
review_threads.review_threads_update_mfa w authenticated
taxonomy_nodes.taxonomy_nodes_admin_write * authenticated
taxonomy_nodes.taxonomy_nodes_delete_mfa d authenticated
taxonomy_nodes.taxonomy_nodes_insert_mfa a authenticated
taxonomy_nodes.taxonomy_nodes_select r anon,authenticated
taxonomy_nodes.taxonomy_nodes_update_mfa w authenticated
tranches.tranches_delete_mfa d authenticated
tranches.tranches_insert_mfa a authenticated
tranches.tranches_select_mfa r authenticated
tranches.tranches_select_visible r anon,authenticated
tranches.tranches_update_mfa w authenticated
uploads.uploads_mfa_gate * authenticated
uploads.uploads_select_own r authenticated
users.users_delete_mfa d authenticated
users.users_insert_mfa a authenticated
users.users_select_public r anon,authenticated
users.users_update_mfa w authenticated
users.users_update_self w authenticated$list$,
  'public policies keep the same commands and roles'
);

select is_empty(
  $$
    with exprs as (
      select pol.polname,
             coalesce(pg_get_expr(pol.polqual, pol.polrelid), '')
               || ' '
               || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') as expr
        from pg_policy pol
        join pg_class c on c.oid = pol.polrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public'
         and c.relkind = 'r'
    )
    select polname
      from exprs
     where regexp_replace(
             expr,
             '\(\s*SELECT\s+auth\.(uid|jwt|role)\(\)(\s+AS\s+\w+)?\s*\)',
             '',
             'gi'
           ) ~* 'auth\.(uid|jwt|role)\s*\('
        or expr ~* 'current_setting\s*\('
  $$,
  'no public policy calls auth.uid, auth.jwt, auth.role, or current_setting directly'
);

select is(
  (
    with exprs as (
      select coalesce(pg_get_expr(pol.polqual, pol.polrelid), '')
               || ' '
               || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') as expr
        from pg_policy pol
        join pg_class c on c.oid = pol.polrelid
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public'
         and c.relkind = 'r'
    )
    select count(*)::int
      from exprs
     where expr ~* '\(\s*SELECT\s+auth\.uid\(\)'
  ),
  38,
  'thirty-eight policies cache auth.uid() in a scalar subquery'
);

select is(
  (
    select string_agg(
             format('%s %s %s', index_name, access_method, column_name),
             E'\n'
             order by index_name
           )
      from (
        select idx.relname::text collate "C" as index_name,
               am.amname::text collate "C" as access_method,
               a.attname::text collate "C" as column_name
          from pg_class idx
          join pg_index i on i.indexrelid = idx.oid
          join pg_class tbl on tbl.oid = i.indrelid
          join pg_namespace n on n.oid = tbl.relnamespace
          join pg_am am on am.oid = idx.relam
          join pg_attribute a on a.attrelid = tbl.oid and a.attnum = i.indkey[0]
         where n.nspname = 'public'
           and idx.relname in (
             'commits_author_id_idx',
             'donations_donor_id_idx',
             'payouts_tranche_id_idx',
             'projects_successor_project_id_idx',
             'review_threads_author_id_idx',
             'review_threads_commit_hash_idx'
           )
      ) as actual
  ),
  $list$commits_author_id_idx btree author_id
donations_donor_id_idx btree donor_id
payouts_tranche_id_idx btree tranche_id
projects_successor_project_id_idx btree successor_project_id
review_threads_author_id_idx btree author_id
review_threads_commit_hash_idx btree commit_hash$list$,
  'the six foreign keys have btree indexes'
);

select ok(
  (
    select p.prosecdef
       and exists (
         select 1
           from unnest(coalesce(p.proconfig, array[]::text[])) as cfg
          where cfg ~ '^search_path=("")?$'
       )
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'project_escrow_balance'
  ),
  'project_escrow_balance stays security definer with an empty search_path'
);

select ok(
  has_function_privilege('anon', 'public.project_escrow_balance(uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.project_escrow_balance(uuid)', 'execute'),
  'escrow balance execute is granted to anon and authenticated'
);

select ok(
  (
    select p.proacl is not null
       and not exists (
         select 1
           from aclexplode(p.proacl) as acl
          where acl.grantee = 0
            and acl.privilege_type = 'EXECUTE'
       )
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'project_escrow_balance'
       and pg_get_function_identity_arguments(p.oid) = 'target_project uuid'
  ),
  'public has no execute grant on project_escrow_balance'
);

select ok(
  (
    select p.prosecdef
       and not has_function_privilege('anon', p.oid, 'execute')
       and has_function_privilege('authenticated', p.oid, 'execute')
       and exists (
         select 1
           from unnest(coalesce(p.proconfig, array[]::text[])) as cfg
          where cfg ~ '^search_path=("")?$'
       )
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname = 'sync_my_orcid'
  ),
  'sync_my_orcid stays security definer with an empty search_path'
);

\ir fixtures/rls_fixture.inc

reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claim.role', 'anon', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

select ok(
  public.project_escrow_balance('d4444444-4444-4444-8444-444444444444') is null,
  'anonymous visitors get a null total for a draft project'
);

select throws_ok(
  $$select id from public.donations$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot read gift rows'
);

select throws_ok(
  $$select escrow_balance_usdc from public.projects$$,
  '42501',
  NULL::text,
  'anonymous visitors cannot read the raw escrow column'
);

select * from finish();

rollback;
