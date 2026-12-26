-- supabase/migrations/20261116172235_record_revisions.sql
-- Project leads record a revision from the desktop workspace.
-- author_id comes from the session, the same way review notes do.
-- Execute is revoked so the function is only reached as the insert trigger.

create or replace function public.set_commit_author()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  new.author_id := auth.uid();
  return new;
end;
$$;

create trigger commits_set_author
  before insert on public.commits
  for each row execute function public.set_commit_author();

create policy commits_insert_own
  on public.commits
  for insert
  to authenticated
  with check (
    author_id = auth.uid()
    and exists (
      select 1
        from public.projects
       where projects.id = commits.project_id
         and projects.owner_id = auth.uid()
    )
  );

create policy lfs_objects_insert_own
  on public.lfs_objects
  for insert
  to authenticated
  with check (
    exists (
      select 1
        from public.projects
       where projects.id = lfs_objects.project_id
         and projects.owner_id = auth.uid()
    )
  );

grant insert (project_id, commit_hash, parent_hash, summary, is_milestone)
  on public.commits to authenticated;

grant insert (oid, project_id, size_bytes, verified)
  on public.lfs_objects to authenticated;

revoke all on function public.set_commit_author() from public, anon, authenticated;

create index commits_project_created_idx
  on public.commits (project_id, created_at desc);
