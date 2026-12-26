#!/usr/bin/env bash
# scripts/phase4-payout-db.sh
# Run the payout ledger test against the local Supabase database.
# Expects `pnpm db:reset` (or `pnpm exec supabase start`) to have succeeded.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

# shellcheck source=scripts/lib/supabase-db.sh
source "${ROOT}/scripts/lib/supabase-db.sh"

DB_URL="$(resolve_supabase_db_url)"
run_pgtap_file "${DB_URL}" supabase/tests/payout_event.test.sql "Payout ledger test"
echo "Payout ledger test passed: payout.paid applied once and the replay was a duplicate."
