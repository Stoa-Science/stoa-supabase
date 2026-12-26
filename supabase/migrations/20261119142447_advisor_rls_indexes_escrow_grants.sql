-- supabase/migrations/20261119142447_advisor_rls_indexes_escrow_grants.sql
-- Advisor follow-up for the public schema. Already-applied migrations stay as they are.
--
-- 1. Every public policy that called auth.uid() directly is dropped and recreated
--    with the same command, roles, and predicate. The call is wrapped as
--    (select auth.uid()) so Postgres evaluates it once per statement.
--    No public policy calls auth.jwt() or auth.role(). Policies that do not
--    call an auth helper are left in place:
--    users_select_public, review_threads_select.
-- 2. Btree indexes cover the six foreign keys that had none.
-- 3. project_escrow_balance stays security definer with an empty search_path.
--    It returns only projects.escrow_balance_usdc, or null when the project is
--    missing or the row is a draft the caller does not own. That column is not
--    granted to anon or authenticated. Gift rows are not readable by anon, so
--    the running balance cannot be rebuilt from tables anon can read. Tranche
--    amounts on listed projects are a different figure (releases, not the
--    balance). The number is therefore not otherwise public. EXECUTE is revoked
--    from anon and from public. authenticated keeps EXECUTE so a signed-in
--    donor or researcher can still read a listed balance, and a project lead
--    can still read a draft balance. service_role is unchanged.
--    sync_my_orcid stays security definer. Its empty search_path is re-asserted.

-- Profiles.
drop policy if exists users_update_self on public.users;
create policy users_update_self
  on public.users
  for update
  to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- Projects.
drop policy if exists projects_select on public.projects;
create policy projects_select
  on public.projects
  for select
  to anon, authenticated
  using (status <> 'draft' or owner_id = (select auth.uid()));

drop policy if exists projects_insert_own on public.projects;
create policy projects_insert_own
  on public.projects
  for insert
  to authenticated
  with check (owner_id = (select auth.uid()) and status = 'draft');

drop policy if exists projects_update_own on public.projects;
create policy projects_update_own
  on public.projects
  for update
  to authenticated
  using (owner_id = (select auth.uid()))
  with check (
    owner_id = (select auth.uid())
    and status in ('draft', 'active', 'paused', 'completed')
  );

-- Revisions and dataset pointers.
drop policy if exists commits_select on public.commits;
create policy commits_select
  on public.commits
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = commits.project_id
         and (projects.status <> 'draft' or projects.owner_id = (select auth.uid()))
    )
  );

drop policy if exists commits_insert_own on public.commits;
create policy commits_insert_own
  on public.commits
  for insert
  to authenticated
  with check (
    author_id = (select auth.uid())
    and exists (
      select 1
        from public.projects
       where projects.id = commits.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

drop policy if exists lfs_objects_select on public.lfs_objects;
create policy lfs_objects_select
  on public.lfs_objects
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = lfs_objects.project_id
         and (projects.status <> 'draft' or projects.owner_id = (select auth.uid()))
    )
  );

drop policy if exists lfs_objects_insert_own on public.lfs_objects;
create policy lfs_objects_insert_own
  on public.lfs_objects
  for insert
  to authenticated
  with check (
    exists (
      select 1
        from public.projects
       where projects.id = lfs_objects.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

-- Reviews. review_threads_select does not call an auth helper and is unchanged.
drop policy if exists review_threads_insert on public.review_threads;
create policy review_threads_insert
  on public.review_threads
  for insert
  to authenticated
  with check (
    author_id = (select auth.uid())
    and exists (
      select 1
        from public.projects
       where projects.id = review_threads.project_id
         and projects.status <> 'draft'
    )
  );

-- Gifts.
drop policy if exists donations_select_involved on public.donations;
create policy donations_select_involved
  on public.donations
  for select
  to authenticated
  using (
    donor_id = (select auth.uid())
    or exists (
      select 1
        from public.projects
       where projects.id = donations.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

-- Check-ins and imported files.
drop policy if exists activity_heartbeats_select on public.activity_heartbeats;
create policy activity_heartbeats_select
  on public.activity_heartbeats
  for select
  to anon, authenticated
  using (
    state <> 'superseded'
    and exists (
      select 1
        from public.projects
       where projects.id = activity_heartbeats.project_id
         and (projects.status <> 'draft' or projects.owner_id = (select auth.uid()))
    )
  );

drop policy if exists osf_files_select on public.osf_files;
create policy osf_files_select
  on public.osf_files
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and (projects.status <> 'draft' or projects.owner_id = (select auth.uid()))
    )
  );

drop policy if exists osf_files_insert_own on public.osf_files;
create policy osf_files_insert_own
  on public.osf_files
  for insert
  to authenticated
  with check (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

drop policy if exists osf_files_update_own on public.osf_files;
create policy osf_files_update_own
  on public.osf_files
  for update
  to authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and projects.owner_id = (select auth.uid())
    )
  )
  with check (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

drop policy if exists osf_files_delete_own on public.osf_files;
create policy osf_files_delete_own
  on public.osf_files
  for delete
  to authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = osf_files.project_id
         and projects.owner_id = (select auth.uid())
    )
  );

-- Releases and bank transfers.
drop policy if exists tranches_select_visible on public.tranches;
create policy tranches_select_visible
  on public.tranches
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects
       where projects.id = tranches.project_id
         and (projects.status <> 'draft' or projects.owner_id = (select auth.uid()))
    )
  );

drop policy if exists payouts_select_lead on public.payouts;
create policy payouts_select_lead
  on public.payouts
  for select
  to authenticated
  using (researcher_id = (select auth.uid()));

-- Foreign keys that had no covering index.
create index if not exists commits_author_id_idx
  on public.commits using btree (author_id);

create index if not exists donations_donor_id_idx
  on public.donations using btree (donor_id);

create index if not exists payouts_tranche_id_idx
  on public.payouts using btree (tranche_id);

create index if not exists projects_successor_project_id_idx
  on public.projects using btree (successor_project_id);

create index if not exists review_threads_author_id_idx
  on public.review_threads using btree (author_id);

-- review_threads_commit_fk is the foreign key on commit_hash.
create index if not exists review_threads_commit_hash_idx
  on public.review_threads using btree (commit_hash);

-- Same return value as before. The grant change is below this definition.
create or replace function public.project_escrow_balance(target_project uuid)
returns numeric
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  found_project public.projects;
begin
  -- Returns projects.escrow_balance_usdc, or null when the row is missing or
  -- the project is a draft the caller does not own. That column is not granted
  -- on public.projects, and anon cannot read gift rows, so the balance is not
  -- otherwise public. anon and public have no EXECUTE. authenticated does,
  -- so a signed-in session can read a listed balance and a lead can read a
  -- draft balance. search_path is empty and every object is schema-qualified.
  select * into found_project from public.projects where id = target_project;
  if not found then
    return null;
  end if;
  if found_project.status = 'draft' and found_project.owner_id is distinct from auth.uid() then
    return null;
  end if;
  return found_project.escrow_balance_usdc;
end;
$$;

revoke all on function public.project_escrow_balance(uuid) from public, anon;
grant execute on function public.project_escrow_balance(uuid) to authenticated;

-- Confirm the profile function keeps its pinned search path. It stays security definer.
alter function public.sync_my_orcid() set search_path = '';
