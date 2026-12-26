-- supabase/migrations/20261119145444_donor_name_attribution.sql
-- A donor may opt in to a public name on a gift. The default is private.
-- Only that donor can change the flag later. Everyone else, including the
-- project lead, cannot flip it. The public reader returns opted-in names,
-- amounts, and dates for listed projects and nothing else. Gifts without a
-- name stay in the escrow total only.

alter table public.donations
  add column show_name boolean not null default false;

comment on column public.donations.show_name is
  'When true, the donor display name may appear on the public supporter list. Default is false.';

create or replace function public.guard_donation_attribution()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  if auth.uid() is distinct from old.donor_id then
    raise exception 'only the donor can change attribution';
  end if;

  new.id := old.id;
  new.project_id := old.project_id;
  new.donor_id := old.donor_id;
  new.amount_usd := old.amount_usd;
  new.fee_covered_by_donor := old.fee_covered_by_donor;
  new.tx_hash := old.tx_hash;
  new.status := old.status;
  new.created_at := old.created_at;
  new.amount_usdc_base := old.amount_usdc_base;
  new.project_share_base := old.project_share_base;
  new.discipline_share_base := old.discipline_share_base;
  new.treasury_share_base := old.treasury_share_base;
  new.charge_usd := old.charge_usd;
  new.onramp_reference := old.onramp_reference;
  return new;
end;
$$;

drop trigger if exists donations_guard_attribution on public.donations;
create trigger donations_guard_attribution
  before update on public.donations
  for each row execute function public.guard_donation_attribution();

revoke all on function public.guard_donation_attribution() from public, anon, authenticated;

drop policy if exists donations_update_own_name on public.donations;
create policy donations_update_own_name
  on public.donations
  for update
  to authenticated
  using (donor_id = (select auth.uid()))
  with check (donor_id = (select auth.uid()));

grant update (show_name) on public.donations to authenticated;

create or replace function public.project_public_donors(target_project uuid)
returns table (
  donor_name text,
  amount_usd numeric,
  gifted_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select users.full_name,
         donations.amount_usd,
         donations.created_at
    from public.donations
    join public.projects on projects.id = donations.project_id
    join public.users on users.id = donations.donor_id
   where donations.project_id = target_project
     and donations.show_name
     and donations.donor_id is not null
     and projects.status <> 'draft'
     and donations.status in ('escrowed', 'cascaded')
   order by donations.created_at desc;
$$;

comment on function public.project_public_donors(uuid) is
  'Public supporter list for a listed project. Returns only the display name, amount, and date of gifts whose donor opted in. Draft projects return no rows. User ids, contact details, and payment identifiers are not returned.';

revoke all on function public.project_public_donors(uuid) from public;
grant execute on function public.project_public_donors(uuid) to anon, authenticated;
