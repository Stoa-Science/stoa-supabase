# Security

Report a vulnerability in private. Do not open a public GitHub issue for a security report, and do not include live keys or data from a real study.

## How to report

1. Open a draft advisory: <https://github.com/Stoa-Science/stoa-supabase/security/advisories/new>
2. Describe the affected area, who can reach it, and a way to reproduce it.
3. If the page is unavailable, the repository owner still needs to turn on private vulnerability reporting under Settings, then Code security. Until that switch is on, contact a maintainer of the Stoa-Science organization directly. Do not send the report to a public channel.

We will acknowledge the report and work on a fix before any public disclosure.

## What to include

- The version or commit you tested.
- Whether the issue is in a SQL migration, a row level security policy, a database RPC or trigger, an Edge Function, or local Auth configuration.
- The impact: data exposure, a broken access check, or a fund movement on a test network.

## MFA recovery

A user who loses their TOTP device stays at AAL1, so the restrictive email MFA policies in `20261226120000_enforce_email_mfa_rls.sql` keep blocking their writes and private reads. Recovery happens by unenrolling the lost factor, never by weakening the policies:

1. Verify the user's identity through a support channel, for example an ORCID or GitHub confirmation already on file.
2. An admin unenrolls the lost TOTP factor:
   - Supabase Dashboard: Authentication, then Users, then the affected user, then remove the lost TOTP factor under the MFA factors list.
   - Or the admin MFA API: `DELETE /auth/v1/admin/users/{user_id}/factors/{factor_id}` with a service role key.
3. The user signs in again with their password and enrolls a fresh TOTP factor. The next session is AAL2 and the normal permissive policies apply.

Do not add temporary exemptions to `public.has_required_mfa()` or the restrictive policies for a locked-out user. Factor unenrollment is the only supported recovery path, and it restores access without weakening RLS enforcement.

## Out of scope

- Mainnet deployment. Stoa refuses mainnet chain ids and live Stripe keys. Do not send a mainnet key.
- Missing rate limits or scanners against a local Supabase stack you started yourself.
- Findings that require a stolen service role key. Treat that key as compromised and rotate it.
- Issues solely in the web app, desktop app, shared packages, or smart contracts. Report those on their respective repositories.

## Dependency exceptions

No `pnpm audit` advisories are ignored in this repository. Run `pnpm audit --audit-level moderate` to verify dependencies.

## Supported versions

Security fixes target the default branch. Release tags, once they exist, will be listed here.
