#!/usr/bin/env bash
# scripts/register-orcid-provider.sh
# Registers ORCID as a Supabase custom OIDC provider (custom:orcid).
# Do not put the client secret in the repository. Export it for this shell only.
set -euo pipefail

: "${ORCID_CLIENT_ID:?Set ORCID_CLIENT_ID}"
: "${ORCID_CLIENT_SECRET:?Set ORCID_CLIENT_SECRET}"
: "${SUPABASE_URL:=http://127.0.0.1:54321}"
: "${SUPABASE_SERVICE_ROLE_KEY:?Set SUPABASE_SERVICE_ROLE_KEY from supabase status}"

curl --fail-with-body -sS -X POST "${SUPABASE_URL}/auth/v1/admin/custom-providers" \
	-H "apikey: ${SUPABASE_SERVICE_ROLE_KEY}" \
	-H "Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}" \
	-H "Content-Type: application/json" \
	-d "$(jq -n \
		--arg id "$ORCID_CLIENT_ID" \
		--arg secret "$ORCID_CLIENT_SECRET" \
		'{
			provider_type: "oidc",
			identifier: "custom:orcid",
			name: "ORCID",
			client_id: $id,
			client_secret: $secret,
			issuer: "https://orcid.org",
			scopes: ["openid"],
			email_optional: true
		}')"
echo
