-- supabase/migrations/20261226120000_enforce_email_mfa_rls.sql
-- Email sessions are the phishing target: a stolen password alone must not reach
-- a researcher's private data. These restrictive policies keep email-authenticated
-- sessions that are not AAL2 (no verified TOTP factor) out of writes and private
-- reads, while published content stays readable and OAuth sessions (github,
-- custom:orcid) keep their existing access. Service role and superuser bypass
-- row security, so server-side settlement and Edge Functions are unaffected.

-- 1. One helper decides whether the current session cleared the bar. A session
--    passes when it is not an authenticated browser role, when the token asserts
--    AAL2, or when it is not an email-authenticated session at all. The amr list
--    and app_metadata.provider together identify email sign-ins; OAuth, SSO, and
--    passkey sessions carry their own method claims and are exempt.
create or replace function public.has_required_mfa()
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select coalesce(auth.role(), '') <> 'authenticated'
      or coalesce(auth.jwt() ->> 'aal', '') = 'aal2'
      or not (
        (
          jsonb_typeof(auth.jwt() -> 'amr') = 'array'
          and exists (
            select 1
              from jsonb_array_elements(auth.jwt() -> 'amr') as entry
             where entry ->> 'method' in ('password', 'otp', 'magiclink', 'recovery')
          )
        )
        or (
          coalesce(auth.jwt() -> 'app_metadata' ->> 'provider', '') = 'email'
          and not (
            jsonb_typeof(auth.jwt() -> 'amr') = 'array'
            and exists (
              select 1
                from jsonb_array_elements(auth.jwt() -> 'amr') as entry
               where entry ->> 'method' in ('oauth', 'sso/saml', 'passkey')
            )
          )
        )
      );
$$;

revoke all on function public.has_required_mfa() from public, anon, authenticated;
grant execute on function public.has_required_mfa() to authenticated;

-- 2. Private tables are gated entirely: email AAL1 sessions cannot read or write
--    them at all. Financial records, uploads, reports, moderation, and field pool
--    ballots never become public, so there is no partial-read carve-out.
create policy donations_mfa_gate
  on public.donations
  as restrictive
  for all
  to authenticated
  using (public.has_required_mfa())
  with check (public.has_required_mfa());

create policy payouts_mfa_gate
  on public.payouts
  as restrictive
  for all
  to authenticated
  using (public.has_required_mfa())
  with check (public.has_required_mfa());

create policy uploads_mfa_gate
  on public.uploads
  as restrictive
  for all
  to authenticated
  using (public.has_required_mfa())
  with check (public.has_required_mfa());

create policy content_reports_mfa_gate
  on public.content_reports
  as restrictive
  for all
  to authenticated
  using (public.has_required_mfa())
  with check (public.has_required_mfa());

create policy moderation_actions_mfa_gate
  on public.moderation_actions
  as restrictive
  for all
  to authenticated
  using (public.has_required_mfa())
  with check (public.has_required_mfa());

create policy field_pool_gifts_mfa_gate
  on public.field_pool_gifts
  as restrictive
  for all
  to authenticated
  using (public.has_required_mfa())
  with check (public.has_required_mfa());

create policy field_pool_votes_mfa_gate
  on public.field_pool_votes
  as restrictive
  for all
  to authenticated
  using (public.has_required_mfa())
  with check (public.has_required_mfa());

-- 3. Publicly readable tables keep their reads, but writes are gated. An email
--    AAL1 session cannot create, edit, or delete rows; it can still read what
--    the permissive policies already allow.
create policy users_insert_mfa
  on public.users
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy users_update_mfa
  on public.users
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy users_delete_mfa
  on public.users
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy projects_insert_mfa
  on public.projects
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy projects_update_mfa
  on public.projects
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy projects_delete_mfa
  on public.projects
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy commits_insert_mfa
  on public.commits
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy commits_update_mfa
  on public.commits
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy commits_delete_mfa
  on public.commits
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy lfs_objects_insert_mfa
  on public.lfs_objects
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy lfs_objects_update_mfa
  on public.lfs_objects
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy lfs_objects_delete_mfa
  on public.lfs_objects
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy osf_files_insert_mfa
  on public.osf_files
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy osf_files_update_mfa
  on public.osf_files
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy osf_files_delete_mfa
  on public.osf_files
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy activity_heartbeats_insert_mfa
  on public.activity_heartbeats
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy activity_heartbeats_update_mfa
  on public.activity_heartbeats
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy activity_heartbeats_delete_mfa
  on public.activity_heartbeats
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy tranches_insert_mfa
  on public.tranches
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy tranches_update_mfa
  on public.tranches
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy tranches_delete_mfa
  on public.tranches
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy published_artifacts_insert_mfa
  on public.published_artifacts
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy published_artifacts_update_mfa
  on public.published_artifacts
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy published_artifacts_delete_mfa
  on public.published_artifacts
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy project_contributors_insert_mfa
  on public.project_contributors
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy project_contributors_update_mfa
  on public.project_contributors
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy project_contributors_delete_mfa
  on public.project_contributors
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy project_summary_translations_insert_mfa
  on public.project_summary_translations
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy project_summary_translations_update_mfa
  on public.project_summary_translations
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy project_summary_translations_delete_mfa
  on public.project_summary_translations
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy review_threads_insert_mfa
  on public.review_threads
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy review_threads_update_mfa
  on public.review_threads
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy review_threads_delete_mfa
  on public.review_threads
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy taxonomy_nodes_insert_mfa
  on public.taxonomy_nodes
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy taxonomy_nodes_update_mfa
  on public.taxonomy_nodes
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy taxonomy_nodes_delete_mfa
  on public.taxonomy_nodes
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

create policy field_pool_cycles_insert_mfa
  on public.field_pool_cycles
  as restrictive
  for insert
  to authenticated
  with check (public.has_required_mfa());

create policy field_pool_cycles_update_mfa
  on public.field_pool_cycles
  as restrictive
  for update
  to authenticated
  using (public.has_required_mfa());

create policy field_pool_cycles_delete_mfa
  on public.field_pool_cycles
  as restrictive
  for delete
  to authenticated
  using (public.has_required_mfa());

-- 4. Draft-sensitive reads. Published content stays readable for everyone, but
--    an email AAL1 session cannot read drafts, draft revisions, or rows attached
--    to a draft project. AAL2 and OAuth sessions keep reading through the
--    existing permissive policies.
create policy projects_select_mfa
  on public.projects
  as restrictive
  for select
  to authenticated
  using (status <> 'draft' or public.has_required_mfa());

create policy commits_select_mfa
  on public.commits
  as restrictive
  for select
  to authenticated
  using (
    public.has_required_mfa()
    or exists (
      select 1
        from public.projects p
       where p.id = project_id
         and p.status <> 'draft'
    )
  );

create policy lfs_objects_select_mfa
  on public.lfs_objects
  as restrictive
  for select
  to authenticated
  using (
    public.has_required_mfa()
    or exists (
      select 1
        from public.projects p
       where p.id = project_id
         and p.status <> 'draft'
    )
  );

create policy osf_files_select_mfa
  on public.osf_files
  as restrictive
  for select
  to authenticated
  using (
    public.has_required_mfa()
    or exists (
      select 1
        from public.projects p
       where p.id = project_id
         and p.status <> 'draft'
    )
  );

create policy activity_heartbeats_select_mfa
  on public.activity_heartbeats
  as restrictive
  for select
  to authenticated
  using (
    public.has_required_mfa()
    or exists (
      select 1
        from public.projects p
       where p.id = project_id
         and p.status <> 'draft'
    )
  );

create policy tranches_select_mfa
  on public.tranches
  as restrictive
  for select
  to authenticated
  using (
    public.has_required_mfa()
    or exists (
      select 1
        from public.projects p
       where p.id = project_id
         and p.status <> 'draft'
    )
  );

create policy project_contributors_select_mfa
  on public.project_contributors
  as restrictive
  for select
  to authenticated
  using (
    public.has_required_mfa()
    or exists (
      select 1
        from public.projects p
       where p.id = project_id
         and p.status <> 'draft'
    )
  );

create policy project_summary_translations_select_mfa
  on public.project_summary_translations
  as restrictive
  for select
  to authenticated
  using (
    public.has_required_mfa()
    or exists (
      select 1
        from public.projects p
       where p.id = project_id
         and p.status <> 'draft'
    )
  );