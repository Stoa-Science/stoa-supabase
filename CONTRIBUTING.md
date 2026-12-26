# Contributing to Stoa

Stoa is the open porch for public science. The code is licensed under the GNU Affero General Public License, version 3 or any later version (`AGPL-3.0-or-later`). The full text is `LICENSE`.

## What we welcome

Fixes, tests, documentation, and features that help researchers publish, review, and fund work in public. Use broad language: researchers, field studies, computational models, clinical trials, and grassroots discovery.

## Setup

- Node.js 22 or newer, and pnpm (the version in `package.json`). Do not use npm or yarn to install dependencies.
- Deno, for the Edge Function tests.
- Docker, for the local Supabase stack.

```sh
pnpm install
cp supabase/functions/.env.example supabase/functions/.env
```

Leave secrets empty in git. Copy real values into untracked env files only.

## Checks

```sh
pnpm test:functions
pnpm check:functions
pnpm audit --audit-level moderate
pnpm db:start
pnpm db:reset
bash scripts/phase4-payout-db.sh
pnpm db:rls
```

Fiat, paymaster, and escrow helper tests stay in test mode and on Base Sepolia. Do not deploy to mainnet, and do not put a mainnet key or live Stripe key in the repo.

## Commits

Use a conventional commit subject: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, or `chore:`.

Keep pull requests focused. Do not commit `.env` files, service role keys, ORCID or OSF client secrets, object storage keys, or Stripe keys.

## Security

Report vulnerabilities in private. See `SECURITY.md`. Do not open a public issue for a security bug.
