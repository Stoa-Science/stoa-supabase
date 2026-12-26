#!/usr/bin/env bash
# scripts/lib/supabase-db.sh
# Shared local database URL discovery and pgTAP execution helper for test scripts.

resolve_supabase_db_url() {
  local db_url="${DATABASE_URL:-}"
  if [[ -z "${db_url}" ]]; then
    local status
    status="$(pnpm exec supabase status -o env)"
    db_url="$(printf '%s\n' "${status}" | awk -F= '/^DB_URL=/{print substr($0, 8)}' | tr -d '"')"
  fi
  if [[ -z "${db_url}" ]]; then
    echo "Local Supabase database URL is not available. Start the stack before this script." >&2
    exit 1
  fi
  printf '%s' "${db_url}"
}

run_pgtap_file() {
  local db_url="$1"
  local file="$2"
  local label="$3"
  local output
  output="$(psql "${db_url}" -tA -v ON_ERROR_STOP=1 -f "${file}")" || {
    printf '%s\n' "${output}"
    echo "${label} failed: ${file}" >&2
    exit 1
  }
  printf '%s\n' "${output}"
  if printf '%s\n' "${output}" | grep -qE '^[[:space:]]*not ok\b'; then
    echo "${label} failed: ${file}" >&2
    exit 1
  fi
}
