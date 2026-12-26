// Vendored copy of packages/fiat/src/stripeConnect.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/fiat/src/stripeConnect.ts

import { isAllowedHttpEndpoint } from './onramp.ts';

export interface StripeConnectEnv {
	STRIPE_CONNECT_API_KEY?: string;
	STRIPE_CONNECT_API_URL?: string;
	ONRAMP_PROVIDER?: string;
	ONRAMP_API_KEY?: string;
	PUBLIC_PORCH_URL?: string;
}

export type ConnectPreflight = 'ready' | 'not_set_up' | 'test_mode_only';

export type ConnectAccountStatus =
	| { status: 'not_set_up' }
	| { status: 'test_mode_only' }
	| { status: 'unavailable' }
	| { status: 'pending'; detailsSubmitted: boolean }
	| { status: 'ready' };

export type ConnectAccountCreateResult =
	| { status: 'not_set_up' }
	| { status: 'test_mode_only' }
	| { status: 'unavailable' }
	| { status: 'ready'; accountId: string };

export type ConnectLinkResult =
	| { status: 'not_set_up' }
	| { status: 'test_mode_only' }
	| { status: 'unavailable' }
	| { status: 'ready'; redirectUrl: string };

const STRIPE_ACCOUNT_ID = /^acct_[A-Za-z0-9]{4,100}$/;
const DEFAULT_STRIPE_API_BASE = 'https://api.stripe.com/v1';

export function isStripeConnectAccountId(value: unknown): value is string {
	return typeof value === 'string' && STRIPE_ACCOUNT_ID.test(value);
}

function resolveConnectKey(env: StripeConnectEnv): string {
	const dedicated = (env.STRIPE_CONNECT_API_KEY ?? '').trim();
	if (dedicated.length > 0) return dedicated;
	if ((env.ONRAMP_PROVIDER ?? '').trim() === 'stripe') {
		return (env.ONRAMP_API_KEY ?? '').trim();
	}
	return '';
}

function resolveApiBase(env: StripeConnectEnv): string | null {
	const custom = (env.STRIPE_CONNECT_API_URL ?? '').trim();
	if (!custom) return DEFAULT_STRIPE_API_BASE;
	if (!isAllowedHttpEndpoint(custom)) return null;
	return custom.replace(/\/+$/, '');
}

function resolvePorchOrigin(env: StripeConnectEnv): string | null {
	const raw = (env.PUBLIC_PORCH_URL ?? '').trim();
	if (!raw || !isAllowedHttpEndpoint(raw)) return null;
	try {
		return new URL(raw).origin;
	} catch {
		return null;
	}
}

export function connectReturnUrls(
	env: StripeConnectEnv
): { returnUrl: string; refreshUrl: string } | null {
	const origin = resolvePorchOrigin(env);
	if (!origin) return null;
	return {
		returnUrl: `${origin}/dashboard?payouts=return`,
		refreshUrl: `${origin}/dashboard?payouts=refresh`
	};
}

/**
 * Preflight check for test-mode Stripe Connect Express onboarding.
 * Live Stripe secret keys are always rejected with `test_mode_only`.
 */
export function preflightStripeConnect(env: StripeConnectEnv): ConnectPreflight {
	const key = resolveConnectKey(env);
	if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) {
		return 'test_mode_only';
	}
	if (!key.startsWith('sk_test_')) return 'not_set_up';
	if (!resolveApiBase(env)) return 'not_set_up';
	if (!resolvePorchOrigin(env)) return 'not_set_up';
	return 'ready';
}

export function stripeConnectConfigured(env: StripeConnectEnv): boolean {
	return preflightStripeConnect(env) === 'ready';
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
	try {
		const body = (await response.json()) as unknown;
		if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
		return body as Record<string, unknown>;
	} catch {
		return null;
	}
}

/**
 * Create a Stripe Connect Express test account configured for transfers/payouts.
 * Uses a deterministic Idempotency-Key with an invariant request payload so concurrent
 * first-click retries resolve to a single Express account within Stripe's window.
 */
export async function createExpressAccount(
	env: StripeConnectEnv,
	input: { userId: string },
	fetchImpl: typeof fetch = fetch
): Promise<ConnectAccountCreateResult> {
	const preflight = preflightStripeConnect(env);
	if (preflight !== 'ready') return { status: preflight };
	const apiBase = resolveApiBase(env);
	const key = resolveConnectKey(env);
	if (!apiBase || !key || !input.userId.trim()) return { status: 'not_set_up' };

	const params = new URLSearchParams();
	params.set('type', 'express');
	params.set('business_type', 'individual');
	params.set('capabilities[transfers][requested]', 'true');
	params.set('metadata[stoa_user_id]', input.userId.trim());

	let response: Response;
	try {
		response = await fetchImpl(`${apiBase}/accounts`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${key}`,
				'content-type': 'application/x-www-form-urlencoded',
				'idempotency-key': `stoa-connect-v1-${input.userId.trim()}`
			},
			body: params
		});
	} catch {
		return { status: 'unavailable' };
	}
	if (!response.ok) return { status: 'unavailable' };
	const body = await readJson(response);
	const accountId = body?.id;
	if (!isStripeConnectAccountId(accountId)) return { status: 'unavailable' };
	return { status: 'ready', accountId };
}

/**
 * Inspect a researcher's Stripe Express account readiness on the server.
 * Never returns account identifiers or raw Stripe requirement details.
 */
export async function readConnectAccountStatus(
	env: StripeConnectEnv,
	accountId: string,
	fetchImpl: typeof fetch = fetch
): Promise<ConnectAccountStatus> {
	const preflight = preflightStripeConnect(env);
	if (preflight !== 'ready') return { status: preflight };
	if (!isStripeConnectAccountId(accountId)) return { status: 'unavailable' };
	const apiBase = resolveApiBase(env);
	const key = resolveConnectKey(env);
	if (!apiBase || !key) return { status: 'not_set_up' };

	let response: Response;
	try {
		response = await fetchImpl(`${apiBase}/accounts/${encodeURIComponent(accountId)}`, {
			method: 'GET',
			headers: { authorization: `Bearer ${key}` }
		});
	} catch {
		return { status: 'unavailable' };
	}
	if (!response.ok) return { status: 'unavailable' };
	const body = await readJson(response);
	if (!body) return { status: 'unavailable' };

	const payoutsEnabled = body.payouts_enabled === true;
	const detailsSubmitted = body.details_submitted === true;
	const capabilities =
		body.capabilities && typeof body.capabilities === 'object'
			? (body.capabilities as Record<string, unknown>)
			: null;
	const transfersCapability = capabilities?.transfers;
	const transfersActive =
		transfersCapability === undefined || transfersCapability === 'active';

	const requirements =
		body.requirements && typeof body.requirements === 'object'
			? (body.requirements as Record<string, unknown>)
			: null;
	const disabledReason =
		typeof requirements?.disabled_reason === 'string' &&
		requirements.disabled_reason.trim().length > 0;
	const currentlyDue = Array.isArray(requirements?.currently_due)
		? requirements.currently_due.length
		: 0;
	const pastDue = Array.isArray(requirements?.past_due) ? requirements.past_due.length : 0;
	const reqErrors = Array.isArray(requirements?.errors) ? requirements.errors.length : 0;

	if (
		payoutsEnabled &&
		detailsSubmitted &&
		transfersActive &&
		!disabledReason &&
		currentlyDue === 0 &&
		pastDue === 0 &&
		reqErrors === 0
	) {
		return { status: 'ready' };
	}
	return { status: 'pending', detailsSubmitted };
}

/**
 * Create a single-use Stripe Connect Account Link for Express onboarding.
 * Return and refresh URLs are derived strictly from PUBLIC_PORCH_URL.
 */
export async function createAccountOnboardingLink(
	env: StripeConnectEnv,
	input: { accountId: string },
	fetchImpl: typeof fetch = fetch
): Promise<ConnectLinkResult> {
	const preflight = preflightStripeConnect(env);
	if (preflight !== 'ready') return { status: preflight };
	if (!isStripeConnectAccountId(input.accountId)) return { status: 'unavailable' };
	const apiBase = resolveApiBase(env);
	const key = resolveConnectKey(env);
	const urls = connectReturnUrls(env);
	if (!apiBase || !key || !urls) return { status: 'not_set_up' };

	const params = new URLSearchParams();
	params.set('account', input.accountId);
	params.set('type', 'account_onboarding');
	params.set('return_url', urls.returnUrl);
	params.set('refresh_url', urls.refreshUrl);
	params.set('collection_options[fields]', 'eventually_due');

	let response: Response;
	try {
		response = await fetchImpl(`${apiBase}/account_links`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${key}`,
				'content-type': 'application/x-www-form-urlencoded'
			},
			body: params
		});
	} catch {
		return { status: 'unavailable' };
	}
	if (!response.ok) return { status: 'unavailable' };
	const body = await readJson(response);
	const redirectUrl = body?.url;
	if (typeof redirectUrl !== 'string' || !isAllowedHttpEndpoint(redirectUrl)) {
		return { status: 'unavailable' };
	}
	return { status: 'ready', redirectUrl };
}

/**
 * Create a single-use Stripe Express Dashboard login link for an already-ready account
 * so researchers can review or update their connected bank details without re-running onboarding.
 */
export async function createExpressLoginLink(
	env: StripeConnectEnv,
	input: { accountId: string },
	fetchImpl: typeof fetch = fetch
): Promise<ConnectLinkResult> {
	const preflight = preflightStripeConnect(env);
	if (preflight !== 'ready') return { status: preflight };
	if (!isStripeConnectAccountId(input.accountId)) return { status: 'unavailable' };
	const apiBase = resolveApiBase(env);
	const key = resolveConnectKey(env);
	if (!apiBase || !key) return { status: 'not_set_up' };

	let response: Response;
	try {
		response = await fetchImpl(
			`${apiBase}/accounts/${encodeURIComponent(input.accountId)}/login_links`,
			{
				method: 'POST',
				headers: {
					authorization: `Bearer ${key}`,
					'content-type': 'application/x-www-form-urlencoded'
				}
			}
		);
	} catch {
		return { status: 'unavailable' };
	}
	if (!response.ok) return { status: 'unavailable' };
	const body = await readJson(response);
	const redirectUrl = body?.url;
	if (typeof redirectUrl !== 'string' || !isAllowedHttpEndpoint(redirectUrl)) {
		return { status: 'unavailable' };
	}
	return { status: 'ready', redirectUrl };
}
