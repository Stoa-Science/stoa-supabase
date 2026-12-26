# STOA: Agentic Development & Architecture Guide

## Project Identity
Stoa (`stoa.science`) is an open-access scientific publishing, open peer-review, and programmable micro-grant platform ("The Open Porch for Public Science"). Target release license: **GNU AGPLv3 or any later version** (`AGPL-3.0-or-later`).

This repository holds the Stoa database (`supabase/migrations`, `supabase/tests`, `supabase/seed.sql`), local Supabase config, the Edge Functions (`supabase/functions/`), and the database test scripts in `scripts/`.

## Locked Tech Stack
- **Backend & Auth (`supabase/`):** Supabase (PostgreSQL, Row Level Security, Edge Functions) + ORCID OAuth (`custom:orcid`) as primary researcher auth alongside GitHub/Google/Microsoft/Email.
- **Vendored helpers:** Edge Functions import shared helpers from `supabase/functions/_shared/vendor/`, copied from Stoa-Science/stoa-shared. Update the copies when the shared source changes.

## Mandatory Context Routing
Read the relevant specification in `Stoa-Science/stoa-web` BEFORE designing or modifying code in that domain:
1. UI copy, researcher workflows, Open Foundations, or OSF imports -> `docs/01-product-and-lifecycle.md` in Stoa-Science/stoa-web
2. Workspace structure, Rust `gix` VCS, Git LFS server/client, or Tauri editor -> `docs/02-architecture-and-vcs.md` in Stoa-Science/stoa-web
3. SQL migrations, RLS policies, Edge Functions, or ORCID OAuth -> `docs/03-database-and-auth.md` in Stoa-Science/stoa-web
4. Donations, Base USDC escrow, milestone drips, or Stripe/ACH payouts -> `docs/04-financial-escrow.md` in Stoa-Science/stoa-web
5. Build order, testing standards, CI/CD, or AGPLv3 open-source prep -> `docs/05-sdlc-and-roadmap.md` in Stoa-Science/stoa-web

## Non-Negotiable Engineering Invariants
1. **No Raw Git or Crypto Exposed to Users:** Researchers click "Save Draft" or "Publish Revision" in the Tauri/Web editor; donors pay with fiat cards. Never surface raw Git/Git LFS CLI prompts, seed phrases, or gas fee prompts in UI flows.
2. **No Server-Side Arbitrary Code Execution:** Stoa renders R (`.Rmd`), Python, and Jupyter outputs statically via the Smart Parser. Never build remote code execution sandboxes.
3. **Zero Hardcoded Secrets:** All API keys, RPC endpoints, and Supabase credentials must load via environment variables with `.env.example` templates.
4. **Inclusive Scientific Framing:** Use broad terminology (*researchers, field studies, computational models, clinical trials, grassroots discovery*) rather than limiting copy to wet labs.

## Private working notes
Private working notes for agents live in the sibling checkout of the private Stoa-Science/stoa-ops repository, expected at `../stoa-ops`. They are not part of this repository. Do not copy them into this repository.
