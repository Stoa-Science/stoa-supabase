-- supabase/migrations/20261117150000_hide_connect_account_from_profile_rpc.sql
-- sync_my_orcid is security definer and returns public.users, so it bypassed the
-- column grant that keeps stripe_connect_account_id off the browser. The value stays
-- in the table for the service role. The profile call returns it as null.
-- Force row level security so the table owner is covered by the same policies.
-- Superusers and roles with bypassrls (service_role) are unchanged.

create or replace function public.sync_my_orcid()
returns public.users
language plpgsql
security definer
set search_path = ''
as $$
declare
  orcid text;
  result public.users;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  select nullif(identity_data ->> 'sub', '')
    into orcid
    from auth.identities
   where user_id = auth.uid()
     and provider = 'custom:orcid'
   limit 1;

  if orcid is not null then
    -- The update trigger keeps role and orcid frozen unless this flag is set.
    -- A browser role still cannot name those columns in its own update.
    perform set_config('stoa.allow_profile_promotion', 'on', true);
    update public.users
       set orcid_id = orcid,
           role = case
             when role in ('moderator', 'admin') then role
             else 'researcher'::public.user_role
           end
     where id = auth.uid();
    perform set_config('stoa.allow_profile_promotion', 'off', true);
  end if;

  select * into result from public.users where id = auth.uid();
  result.stripe_connect_account_id := null;
  return result;
end;
$$;

revoke all on function public.sync_my_orcid() from public, anon;
grant execute on function public.sync_my_orcid() to authenticated;

-- A gift row without a USDC amount used to return before the session checks, so a
-- browser role with insert rights could choose another donor and a settled status.
-- No browser role has that insert right. The trigger now applies the same checks
-- whether or not the USDC amount is present.
create or replace function public.enforce_donation_split()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    new.donor_id := auth.uid();
    new.status := 'pending';
    new.tx_hash := null;
  end if;

  if new.amount_usdc_base is null then
    return new;
  end if;
  if new.amount_usdc_base < 0 then
    raise exception 'gift amount cannot be negative';
  end if;

  new.project_share_base := (new.amount_usdc_base * 9000) / 10000;
  new.discipline_share_base := (new.amount_usdc_base * 500) / 10000;
  new.treasury_share_base := new.amount_usdc_base
    - new.project_share_base
    - new.discipline_share_base;
  return new;
end;
$$;

revoke all on function public.enforce_donation_split() from public, anon, authenticated;

-- The old profile policy compared stripe_connect_account_id inside the check.
-- That column is not granted to browser roles, so a normal name edit failed
-- with permission denied. Hidden fields are now frozen in a trigger, and the
-- policy only checks that the row is the caller's.
create or replace function public.guard_user_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  stored public.users;
  invoker text := current_setting('role', true);
begin
  if invoker is null or invoker in ('', 'none') then
    invoker := session_user;
  end if;
  -- service_role and superusers may change hidden profile fields.
  -- The role GUC is the invoker; current_user here is the function owner.
  if exists (
    select 1
      from pg_catalog.pg_roles
     where rolname = invoker
       and (rolsuper or rolbypassrls)
  ) then
    return new;
  end if;

  -- OLD hides columns the caller cannot select, so read the stored row here.
  select * into stored from public.users where users.id = old.id;
  if not found then
    return new;
  end if;

  new.id := stored.id;
  new.stripe_connect_account_id := stored.stripe_connect_account_id;

  if current_setting('stoa.allow_profile_promotion', true) = 'on' then
    if new.role is distinct from stored.role
       and not (stored.role = 'donor' and new.role = 'researcher') then
      new.role := stored.role;
    end if;
  else
    new.role := stored.role;
    new.orcid_id := stored.orcid_id;
  end if;

  return new;
end;
$$;

drop trigger if exists users_guard_update on public.users;
create trigger users_guard_update
  before update on public.users
  for each row execute function public.guard_user_update();

revoke all on function public.guard_user_update() from public, anon, authenticated;

drop policy if exists users_update_self on public.users;
create policy users_update_self
  on public.users
  for update
  to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

alter table public.users force row level security;
alter table public.projects force row level security;
alter table public.commits force row level security;
alter table public.lfs_objects force row level security;
alter table public.review_threads force row level security;
alter table public.donations force row level security;
alter table public.activity_heartbeats force row level security;
alter table public.osf_files force row level security;
alter table public.tranches force row level security;
alter table public.payouts force row level security;
alter table public.stripe_events force row level security;
