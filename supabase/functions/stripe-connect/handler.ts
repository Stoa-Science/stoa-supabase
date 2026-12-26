// supabase/functions/stripe-connect/handler.ts
import {
	createAccountOnboardingLink,
	createExpressAccount,
	createExpressLoginLink,
	isStripeConnectAccountId,
	preflightStripeConnect,
	readConnectAccountStatus,
	type StripeConnectEnv
} from '../_shared/vendor/fiat/stripeConnect.ts';
import { serviceHeaders } from '../_shared/admin.ts';
import { json } from '../_shared/http.ts';

export interface StripeConnectDeps {
	rest: { url: string; serviceKey: string } | null;
	connectEnv: StripeConnectEnv;
	requireUserId: (request: Request) => Promise<string | null>;
	fetchImpl?: typeof fetch;
}

interface UserPayoutRow {
	id?: string;
	role?: string;
	orcid_id?: string | null;
	stripe_connect_account_id?: string | null;
}

const VERIFIED_RESEARCHER_ROLES = new Set(['researcher', 'moderator', 'admin']);

function isVerifiedResearcher(row: UserPayoutRow | undefined): boolean {
	if (!row) return false;
	if (!row.role || !VERIFIED_RESEARCHER_ROLES.has(row.role)) return false;
	return typeof row.orcid_id === 'string' && row.orcid_id.trim().length > 0;
}

async function loadUserPayoutRow(
	rest: { url: string; serviceKey: string },
	userId: string,
	fetchImpl: typeof fetch
): Promise<{ ok: true; row: UserPayoutRow | undefined } | { ok: false }> {
	const response = await fetchImpl(
		`${rest.url}/rest/v1/users?id=eq.${encodeURIComponent(userId)}&select=id,role,orcid_id,stripe_connect_account_id`,
		{ headers: serviceHeaders(rest.serviceKey) }
	);
	if (!response.ok) return { ok: false };
	const rows = (await response.json().catch(() => null)) as UserPayoutRow[] | null;
	if (!Array.isArray(rows)) return { ok: false };
	return { ok: true, row: rows[0] };
}

export async function handleStripeConnect(
	request: Request,
	deps: StripeConnectDeps
): Promise<Response> {
	if (request.method === 'OPTIONS') return json({ status: 'ok' });
	if (request.method !== 'GET' && request.method !== 'POST') {
		return json({ status: 'method_not_allowed' }, 405);
	}

	const preflight = preflightStripeConnect(deps.connectEnv);
	if (!deps.rest || preflight !== 'ready') {
		if (request.method === 'GET') {
			return json({ status: !deps.rest ? 'not_set_up' : preflight }, 200);
		}
		if (!deps.rest || preflight === 'not_set_up') {
			return json({ status: 'not_set_up' }, 503);
		}
		return json({ status: preflight }, 400);
	}

	const userId = await deps.requireUserId(request);
	if (!userId) return json({ status: 'sign_in' }, 401);

	const fetchImpl = deps.fetchImpl ?? fetch;
	const userLookup = await loadUserPayoutRow(deps.rest, userId, fetchImpl);
	if (!userLookup.ok) return json({ status: 'unavailable' }, 502);

	const user = userLookup.row;
	if (!isVerifiedResearcher(user)) {
		return json({ status: 'not_researcher' }, request.method === 'GET' ? 200 : 403);
	}

	const storedAccountId = user?.stripe_connect_account_id ?? null;

	if (request.method === 'GET') {
		if (!storedAccountId) return json({ status: 'not_connected' });
		const accountStatus = await readConnectAccountStatus(
			deps.connectEnv,
			storedAccountId,
			fetchImpl
		);
		if (accountStatus.status === 'ready') return json({ status: 'ready' });
		if (accountStatus.status === 'pending') {
			return json({ status: 'pending', detailsSubmitted: accountStatus.detailsSubmitted });
		}
		if (accountStatus.status === 'not_set_up' || accountStatus.status === 'test_mode_only') {
			return json({ status: accountStatus.status }, 200);
		}
		return json({ status: 'unavailable' }, 502);
	}

	let accountId: string;
	let useDashboardLink = false;

	if (storedAccountId) {
		if (!isStripeConnectAccountId(storedAccountId)) {
			return json({ status: 'unavailable' }, 502);
		}
		accountId = storedAccountId;
		const currentStatus = await readConnectAccountStatus(deps.connectEnv, accountId, fetchImpl);
		if (currentStatus.status === 'ready') {
			useDashboardLink = true;
		} else if (currentStatus.status !== 'pending') {
			return json({ status: 'unavailable' }, 502);
		}
	} else {
		const created = await createExpressAccount(deps.connectEnv, { userId }, fetchImpl);
		if (created.status !== 'ready') {
			const status =
				created.status === 'not_set_up' ? 503 : created.status === 'test_mode_only' ? 400 : 502;
			return json({ status: created.status }, status);
		}

		const saved = await fetchImpl(`${deps.rest.url}/rest/v1/rpc/save_researcher_connect_account`, {
			method: 'POST',
			headers: serviceHeaders(deps.rest.serviceKey),
			body: JSON.stringify({
				p_user_id: userId,
				p_account_id: created.accountId
			})
		});
		if (!saved.ok) {
			console.error('could not save connect account id');
			return json({ status: 'unavailable' }, 502);
		}
		const canonical = (await saved.json().catch(() => null)) as unknown;
		if (!isStripeConnectAccountId(canonical)) {
			console.error('unexpected connect account rpc response');
			return json({ status: 'unavailable' }, 502);
		}
		accountId = canonical;
	}

	const link = useDashboardLink
		? await createExpressLoginLink(deps.connectEnv, { accountId }, fetchImpl)
		: await createAccountOnboardingLink(deps.connectEnv, { accountId }, fetchImpl);
	if (link.status !== 'ready') {
		const status =
			link.status === 'not_set_up' ? 503 : link.status === 'test_mode_only' ? 400 : 502;
		return json({ status: link.status }, status);
	}

	return json({
		status: 'ready',
		flow: useDashboardLink ? 'dashboard' : 'onboarding',
		redirectUrl: link.redirectUrl
	});
}
