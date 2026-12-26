#!/usr/bin/env bash
# scripts/rls-penetration.sh
# Run the row level security penetration tests against the local database.
# Expects `pnpm db:reset` (or `pnpm exec supabase start`) to have succeeded.
# The shared rows live in supabase/tests/fixtures/rls_fixture.inc and are
# included by the test files. That file is not .sql, so `supabase test db`
# does not run it on its own.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

# shellcheck source=scripts/lib/supabase-db.sh
source "${ROOT}/scripts/lib/supabase-db.sh"

DB_URL="$(resolve_supabase_db_url)"

for test_file in \
  supabase/tests/rls_access.test.sql \
  supabase/tests/rls_escalation.test.sql \
  supabase/tests/advisor_fixes.test.sql \
  supabase/tests/donor_attribution.test.sql \
  supabase/tests/hardening_identity_escrow.test.sql \
  supabase/tests/taxonomy_search.test.sql \
  supabase/tests/publishing_moderation.test.sql \
  supabase/tests/forks_coauthors.test.sql \
  supabase/tests/topic_gifts_voting.test.sql \
  supabase/tests/checkout_event.test.sql \
  supabase/tests/summary_translations.test.sql \
  supabase/tests/mfa_enforcement.test.sql; do
  run_pgtap_file "${DB_URL}" "${test_file}" "RLS penetration tests"
done

echo "RLS penetration tests passed."
