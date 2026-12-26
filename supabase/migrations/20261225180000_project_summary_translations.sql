-- supabase/migrations/20261225180000_project_summary_translations.sql
-- Stores clearly labeled translations of a project's plain_english_summary so
-- readers browsing in Spanish, French, or English can read translated summaries
-- with explicit machine-translation disclosure and stale-source detection.

create table public.project_summary_translations (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  target_language text not null,
  source_language text not null default 'en',
  source_sha256 text not null,
  translated_summary text not null,
  is_machine_translated boolean not null default true,
  provider_label text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint project_summary_translations_unique unique (project_id, target_language),
  constraint project_summary_translations_target_lang check (target_language ~ '^[a-z]{2}$'),
  constraint project_summary_translations_source_lang check (source_language ~ '^[a-z]{2}$'),
  constraint project_summary_translations_distinct_lang check (target_language <> source_language),
  constraint project_summary_translations_sha256 check (source_sha256 ~ '^[0-9a-f]{64}$'),
  constraint project_summary_translations_body_len check (
    char_length(btrim(translated_summary)) between 1 and 4000
  ),
  constraint project_summary_translations_provider_len check (
    provider_label is null or char_length(btrim(provider_label)) between 1 and 120
  )
);

create index project_summary_translations_project_id_idx
  on public.project_summary_translations (project_id);

alter table public.project_summary_translations enable row level security;
alter table public.project_summary_translations force row level security;

revoke all on public.project_summary_translations from public, anon, authenticated, service_role;

create or replace function public.guard_project_summary_translation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  parent_project public.projects;
begin
  if tg_op = 'UPDATE' then
    if new.id <> old.id
       or new.project_id <> old.project_id
       or new.target_language <> old.target_language
       or new.created_at <> old.created_at then
      raise exception 'immutable translation identity fields cannot be modified';
    end if;
    new.updated_at := now();
  end if;

  select *
    into parent_project
    from public.projects as projects
   where projects.id = new.project_id;

  if not found then
    raise exception 'project not found';
  end if;

  if parent_project.status = 'halted' then
    raise exception 'translations cannot be modified on a halted project';
  end if;

  new.target_language := lower(btrim(coalesce(new.target_language, '')));
  new.source_language := lower(btrim(coalesce(parent_project.language_code, 'en')));
  new.source_sha256 := lower(btrim(coalesce(new.source_sha256, '')));
  new.translated_summary := btrim(coalesce(new.translated_summary, ''));
  new.provider_label := nullif(btrim(coalesce(new.provider_label, '')), '');

  if new.target_language = new.source_language then
    raise exception 'target_language must differ from the project primary language';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_project_summary_translation() from public, anon, authenticated;

create trigger project_summary_translations_guard
  before insert or update on public.project_summary_translations
  for each row execute function public.guard_project_summary_translation();

create policy project_summary_translations_select
  on public.project_summary_translations
  for select
  to anon, authenticated
  using (
    exists (
      select 1
        from public.projects as projects
       where projects.id = project_summary_translations.project_id
         and (
           projects.status in ('active', 'paused', 'open_foundation', 'completed')
           or projects.owner_id = (select auth.uid())
           or exists (
             select 1
               from public.users as staff
              where staff.id = (select auth.uid())
                and staff.role in ('moderator', 'admin')
           )
         )
    )
  );

create policy project_summary_translations_insert_owner
  on public.project_summary_translations
  for insert
  to authenticated
  with check (
    exists (
      select 1
        from public.projects as projects
       where projects.id = project_summary_translations.project_id
         and projects.owner_id = (select auth.uid())
         and projects.status <> 'halted'
    )
  );

create policy project_summary_translations_update_owner
  on public.project_summary_translations
  for update
  to authenticated
  using (
    exists (
      select 1
        from public.projects as projects
       where projects.id = project_summary_translations.project_id
         and projects.owner_id = (select auth.uid())
         and projects.status <> 'halted'
    )
  )
  with check (
    exists (
      select 1
        from public.projects as projects
       where projects.id = project_summary_translations.project_id
         and projects.owner_id = (select auth.uid())
         and projects.status <> 'halted'
    )
  );

create policy project_summary_translations_delete_owner
  on public.project_summary_translations
  for delete
  to authenticated
  using (
    exists (
      select 1
        from public.projects as projects
       where projects.id = project_summary_translations.project_id
         and projects.owner_id = (select auth.uid())
         and projects.status <> 'halted'
    )
  );

grant select (
  id,
  project_id,
  target_language,
  source_language,
  source_sha256,
  translated_summary,
  is_machine_translated,
  provider_label,
  created_at,
  updated_at
) on public.project_summary_translations to anon, authenticated;

grant insert (
  project_id,
  target_language,
  source_sha256,
  translated_summary,
  is_machine_translated,
  provider_label
) on public.project_summary_translations to authenticated;

grant update (
  source_sha256,
  translated_summary,
  is_machine_translated,
  provider_label
) on public.project_summary_translations to authenticated;

grant delete on public.project_summary_translations to authenticated;
grant select, insert, update, delete on public.project_summary_translations to service_role;
