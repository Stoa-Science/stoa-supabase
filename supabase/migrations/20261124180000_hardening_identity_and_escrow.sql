-- supabase/migrations/20261124180000_hardening_identity_and_escrow.sql
-- ORCID promotion from the auth identity trigger, donor attribution for gifts
-- whose donor row was removed, and a row lock around milestone release records.
-- Already-applied migrations stay untouched.

-- 1. GoTrue inserts the ORCID identity as supabase_auth_admin. That role is not
--    a superuser and does not bypass row security, so users_guard_update would
--    put the old role and orcid_id back. The same transaction-local flag that
--    sync_my_orcid sets lets this one update through, then turns the flag off.
create or replace function public.handle_new_identity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  orcid text;
begin
  if new.provider is distinct from 'custom:orcid' then
    return new;
  end if;

  orcid := nullif(new.identity_data ->> 'sub', '');
  if orcid is null then
    orcid := nullif(new.identity_data ->> 'orcid', '');
  end if;
  if orcid is null then
    return new;
  end if;

  perform set_config('stoa.allow_profile_promotion', 'on', true);
  update public.users
     set orcid_id = orcid,
         role = case
           when role in ('moderator', 'admin') then role
           else 'researcher'::public.user_role
         end
   where id = new.user_id
     and (orcid_id is distinct from orcid or role = 'donor');
  perform set_config('stoa.allow_profile_promotion', 'off', true);

  return new;
end;
$$;

revoke all on function public.handle_new_identity() from public, anon, authenticated;

-- 2. NULL is not distinct from NULL, so a missing uid used to pass the donor
--    check on a gift whose donor_id was set null by ON DELETE SET NULL.
--    The donor can still change the public name flag. service_role can still
--    change the row. postgres and other superuser or bypassrls roles can still
--    maintain an orphaned gift. Everyone else is rejected. Financial columns
--    stay frozen for every caller except service_role, matching the previous
--    trigger.
create or replace function public.guard_donation_attribution()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  invoker text := current_setting('role', true);
  privileged boolean;
begin
  if coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;

  if invoker is null or invoker in ('', 'none') then
    invoker := session_user;
  end if;

  privileged := invoker in ('postgres', 'supabase_admin')
    or exists (
      select 1
        from pg_catalog.pg_roles
       where rolname = invoker
         and (rolsuper or rolbypassrls)
    );

  if not (
    (auth.uid() is not null and old.donor_id is not null and auth.uid() = old.donor_id)
    or (old.donor_id is null and privileged)
  ) then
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

revoke all on function public.guard_donation_attribution() from public, anon, authenticated;

-- 3. record_milestone_release writes a release the oracle already executed
--    on chain. Project status in this database (draft, paused, halted) is not
--    a mirror of the contract, so it must not refuse the ledger row.
--    The project row is locked first. The existing-release lookup runs again
--    after that lock so two concurrent calls return the same tranche id
--    instead of hitting tranches_project_commit.
create or replace function public.record_milestone_release(
  target_project uuid,
  target_commit text,
  amount_base bigint,
  release_nonce bigint,
  release_tx text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing_id uuid;
  locked_project public.projects;
  release_usdc numeric(20, 6);
  tranche_id uuid;
  payout_id uuid;
begin
  if coalesce(auth.role(), '') is distinct from 'service_role' then
    raise exception 'not allowed';
  end if;
  if amount_base is null or amount_base <= 0 then
    raise exception 'release amount must be positive';
  end if;
  if target_commit is null or target_commit !~ '^[0-9a-f]{64}$' then
    raise exception 'milestone attestation must be 64 hex characters';
  end if;

  select * into locked_project
    from public.projects
   where id = target_project
   for update;
  if not found then
    raise exception 'project not found';
  end if;

  select id into existing_id
    from public.tranches
   where project_id = target_project
     and commit_hash = target_commit;
  if existing_id is not null then
    return existing_id;
  end if;

  release_usdc := amount_base::numeric / 1000000;
  if locked_project.escrow_balance_usdc < release_usdc then
    raise exception 'insufficient project escrow balance';
  end if;

  insert into public.tranches (project_id, commit_hash, amount_usdc_base, nonce, status, tx_hash, unlocked_at)
  values (target_project, target_commit, amount_base, release_nonce, 'unlocked', release_tx, now())
  returning id into tranche_id;

  update public.projects
     set escrow_balance_usdc = escrow_balance_usdc - release_usdc
   where id = target_project;

  insert into public.payouts (project_id, tranche_id, researcher_id, amount_usdc_base, status, test_mode)
  values (target_project, tranche_id, locked_project.owner_id, amount_base, 'pending', true)
  returning id into payout_id;

  return tranche_id;
end;
$$;

revoke all on function public.record_milestone_release(uuid, text, bigint, bigint, text) from public, anon, authenticated;
grant execute on function public.record_milestone_release(uuid, text, bigint, bigint, text) to service_role;
