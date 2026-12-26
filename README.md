# Stoa Supabase

The database, row level security policies, and Edge Functions for [Stoa](https://stoa.science), the open porch for public science.

License: GNU AGPLv3 or later. See `LICENSE`.

Edge Functions that used shared helpers from the shared packages now import vendored copies under `supabase/functions/_shared/vendor/`. Each copy names its source file.

## First run

Docker is required for the local stack.

```sh
pnpm install
pnpm db:start
pnpm db:status
cp supabase/functions/.env.example supabase/functions/.env
```

To register ORCID against the local Auth service, copy `.env.example` to `supabase/.env.local`, fill in `ORCID_CLIENT_ID`, `ORCID_CLIENT_SECRET`, and `SUPABASE_SERVICE_ROLE_KEY`, then run `./scripts/register-orcid-provider.sh`. Edge Function environment variables live in `supabase/functions/.env.example`.

## Checks

```sh
pnpm test:functions
pnpm check:functions
pnpm audit --audit-level moderate
pnpm db:reset
bash scripts/phase4-payout-db.sh
pnpm db:rls
```

If `psql` is not installed on the host, run `pnpm exec supabase test db` to execute the pgTAP suites inside the local database container.

## Security

Report vulnerabilities in private. See `SECURITY.md`.
