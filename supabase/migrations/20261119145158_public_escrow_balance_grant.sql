-- supabase/migrations/20261119145158_public_escrow_balance_grant.sql
-- Listed escrow totals are public, the same way a public funding page shows a
-- running total. The previous migration revoked anonymous execute. This one
-- grants it back. The function stays security definer with an empty search_path
-- and still returns only the single total. A missing project or a draft the
-- caller does not own returns null, so drafts stay hidden. Gift rows and the
-- raw balance column stay unreadable by anon.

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
  -- Returns only projects.escrow_balance_usdc. Null when the row is missing
  -- or the project is a draft the caller does not own. Objects stay
  -- schema-qualified because search_path is empty.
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

comment on function public.project_escrow_balance(uuid) is
  'Intentionally public for funding transparency. Returns only the aggregate escrow total for one project, or null when the project is missing or is a draft the caller does not own.';

revoke all on function public.project_escrow_balance(uuid) from public;
grant execute on function public.project_escrow_balance(uuid) to anon, authenticated;
