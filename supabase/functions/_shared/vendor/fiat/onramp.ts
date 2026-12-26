// Vendored copy of packages/fiat/src/onramp.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/fiat/src/onramp.ts

import {
	cardChargeCents,
	parseGiftDollars,
	splitFieldPoolUsdcBase,
	splitUsdcBase
} from './split.ts';

export interface OnrampEnv {
	ONRAMP_PROVIDER?: string;
	ONRAMP_API_KEY?: string;
	ONRAMP_API_URL?: string;
	ONRAMP_NETWORK?: string;
	ONRAMP_SUCCESS_URL?: string;
	ONRAMP_CANCEL_URL?: string;
}

export interface OnrampInput {
	projectId: string;
	amountUsd: string;
	coverProcessingFee: boolean;
	/** Server-side settlement address. Never shown in the porch. */
	destinationAddress?: string;
}

export interface FieldPoolOnrampInput {
	fieldId: string;
	subfieldId?: string | null;
	amountUsd: string;
	coverProcessingFee: boolean;
	/** Server-side field pool settlement address (required for Coinbase, optional for Stripe). */
	destinationAddress?: string;
}

export type OnrampStart =
	| { status: 'not_set_up' }
	| { status: 'test_mode_only' }
	| { status: 'refused' }
	| { status: 'unavailable' }
	| { status: 'invalid_amount' }
	| { status: 'ready'; redirectUrl: string; provider: 'stripe' | 'coinbase'; reference: string };

const REFUSED_NETWORKS = new Set(['base', 'ethereum', 'mainnet']);

export function isAllowedHttpEndpoint(value: string): boolean {
	try {
		const url = new URL(value);
		if (url.username || url.password) return false;
		if (url.protocol === 'https:') return true;
		if (url.protocol === 'http:') {
			return (
				url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
			);
		}
		return false;
	} catch {
		return false;
	}
}

function providerOf(env: OnrampEnv): 'stripe' | 'coinbase' | null {
	const provider = (env.ONRAMP_PROVIDER ?? '').trim();
	if (provider === 'stripe' || provider === 'coinbase') return provider;
	return null;
}

/** Shared preflight gatekeep used by both the Edge Function and `startOnramp`. */
export function preflightOnramp(
	env: OnrampEnv
): 'ready' | 'not_set_up' | 'test_mode_only' | 'refused' {
	const key = (env.ONRAMP_API_KEY ?? '').trim();
	if (key.startsWith('sk_live_')) return 'test_mode_only';
	const network = (env.ONRAMP_NETWORK ?? '').trim();
	if (REFUSED_NETWORKS.has(network)) return 'refused';
	return onrampConfigured(env) ? 'ready' : 'not_set_up';
}

/** True only when a test-mode provider can be called. Live keys and mainnet networks are not ready. */
export function onrampConfigured(env: OnrampEnv): boolean {
	const provider = providerOf(env);
	const key = (env.ONRAMP_API_KEY ?? '').trim();
	if (!provider || key.length === 0) return false;
	if (REFUSED_NETWORKS.has((env.ONRAMP_NETWORK ?? '').trim())) return false;
	if (provider === 'stripe') {
		if (!key.startsWith('sk_test_')) return false;
		const successUrl = (env.ONRAMP_SUCCESS_URL ?? '').trim();
		const cancelUrl = (env.ONRAMP_CANCEL_URL ?? '').trim();
		const apiUrl = (env.ONRAMP_API_URL ?? '').trim();
		if (!isAllowedHttpEndpoint(successUrl) || !isAllowedHttpEndpoint(cancelUrl)) return false;
		if (apiUrl && !isAllowedHttpEndpoint(apiUrl)) return false;
	}
	if (provider === 'coinbase') {
		if ((env.ONRAMP_NETWORK ?? '').trim() !== 'base-sepolia') return false;
		if (!isAllowedHttpEndpoint((env.ONRAMP_API_URL ?? '').trim())) return false;
	}
	return true;
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
	try {
		const body = (await response.json()) as unknown;
		if (!body || typeof body !== 'object') return null;
		return body as Record<string, unknown>;
	} catch {
		return null;
	}
}

/**
 * Start a fiat gift. Stripe Checkout is test-mode only. Coinbase is limited to Base Sepolia.
 * Missing configuration returns not_set_up and does not call the provider.
 */
export async function startOnramp(
	env: OnrampEnv,
	input: OnrampInput,
	fetchImpl: typeof fetch = fetch
): Promise<OnrampStart> {
	const preflight = preflightOnramp(env);
	if (preflight !== 'ready') return { status: preflight };
	const provider = providerOf(env);
	if (!provider) return { status: 'not_set_up' };
	const key = (env.ONRAMP_API_KEY ?? '').trim();

	const giftBase = parseGiftDollars(input.amountUsd);
	if (giftBase == null) return { status: 'invalid_amount' };
	const chargeCents = cardChargeCents(giftBase, input.coverProcessingFee);
	const split = splitUsdcBase(giftBase);

	if (provider === 'stripe') {
		const endpoint =
			(env.ONRAMP_API_URL ?? '').trim() || 'https://api.stripe.com/v1/checkout/sessions';
		const params = new URLSearchParams();
		params.set('mode', 'payment');
		params.set('success_url', (env.ONRAMP_SUCCESS_URL ?? '').trim());
		params.set('cancel_url', (env.ONRAMP_CANCEL_URL ?? '').trim());
		params.set('line_items[0][quantity]', '1');
		params.set('line_items[0][price_data][currency]', 'usd');
		params.set('line_items[0][price_data][unit_amount]', chargeCents.toString());
		params.set(
			'line_items[0][price_data][product_data][name]',
			'Gift to a public research project'
		);
		params.set('metadata[project_id]', input.projectId);
		params.set('metadata[gift_base]', giftBase.toString());
		params.set('metadata[project_share_base]', split.project.toString());
		const response = await fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${key}`,
				'content-type': 'application/x-www-form-urlencoded'
			},
			body: params
		});
		if (!response.ok) return { status: 'unavailable' };
		const body = await readJson(response);
		const redirectUrl = body?.url;
		const reference = body?.id;
		if (
			typeof redirectUrl !== 'string' ||
			!isAllowedHttpEndpoint(redirectUrl) ||
			typeof reference !== 'string'
		) {
			return { status: 'unavailable' };
		}
		return { status: 'ready', redirectUrl, provider, reference };
	}

	const endpoint = (env.ONRAMP_API_URL ?? '').trim();
	const response = await fetchImpl(endpoint, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${key}`,
			'content-type': 'application/json'
		},
		body: JSON.stringify({
			asset: 'USDC',
			network: 'base-sepolia',
			purchaseAmount: input.amountUsd,
			destinationAddress: input.destinationAddress ?? null
		})
	});
	if (!response.ok) return { status: 'unavailable' };
	const body = await readJson(response);
	const redirectUrl = body?.redirectUrl;
	const reference = body?.reference ?? body?.id;
	if (
		typeof redirectUrl !== 'string' ||
		!isAllowedHttpEndpoint(redirectUrl) ||
		typeof reference !== 'string'
	) {
		return { status: 'unavailable' };
	}
	return { status: 'ready', redirectUrl, provider: 'coinbase', reference };
}

/**
 * Start a direct fiat gift to a discipline / field grant pool (95% pool, 5% operations).
 * Stripe Checkout stays test-mode only; Coinbase requires a server-side destination address.
 */
export async function startFieldPoolOnramp(
	env: OnrampEnv,
	input: FieldPoolOnrampInput,
	fetchImpl: typeof fetch = fetch
): Promise<OnrampStart> {
	const preflight = preflightOnramp(env);
	if (preflight !== 'ready') return { status: preflight };
	const provider = providerOf(env);
	if (!provider) return { status: 'not_set_up' };
	const key = (env.ONRAMP_API_KEY ?? '').trim();

	const giftBase = parseGiftDollars(input.amountUsd);
	if (giftBase == null) return { status: 'invalid_amount' };
	const chargeCents = cardChargeCents(giftBase, input.coverProcessingFee);
	const split = splitFieldPoolUsdcBase(giftBase);
	const normalizedSubfield =
		typeof input.subfieldId === 'string' && input.subfieldId.trim().length > 0
			? input.subfieldId.trim()
			: null;

	if (provider === 'stripe') {
		const endpoint =
			(env.ONRAMP_API_URL ?? '').trim() || 'https://api.stripe.com/v1/checkout/sessions';
		const params = new URLSearchParams();
		params.set('mode', 'payment');
		params.set('success_url', (env.ONRAMP_SUCCESS_URL ?? '').trim());
		params.set('cancel_url', (env.ONRAMP_CANCEL_URL ?? '').trim());
		params.set('line_items[0][quantity]', '1');
		params.set('line_items[0][price_data][currency]', 'usd');
		params.set('line_items[0][price_data][unit_amount]', chargeCents.toString());
		params.set(
			'line_items[0][price_data][product_data][name]',
			'Gift to a public research field grant pool'
		);
		params.set('metadata[gift_kind]', 'field_pool');
		params.set('metadata[field_id]', input.fieldId);
		if (normalizedSubfield) {
			params.set('metadata[subfield_id]', normalizedSubfield);
		}
		params.set('metadata[gift_base]', giftBase.toString());
		params.set('metadata[pool_share_base]', split.pool.toString());
		const response = await fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${key}`,
				'content-type': 'application/x-www-form-urlencoded'
			},
			body: params
		});
		if (!response.ok) return { status: 'unavailable' };
		const body = await readJson(response);
		const redirectUrl = body?.url;
		const reference = body?.id;
		if (
			typeof redirectUrl !== 'string' ||
			!isAllowedHttpEndpoint(redirectUrl) ||
			typeof reference !== 'string'
		) {
			return { status: 'unavailable' };
		}
		return { status: 'ready', redirectUrl, provider, reference };
	}

	const destinationAddress = (input.destinationAddress ?? '').trim();
	if (!destinationAddress) return { status: 'not_set_up' };

	const endpoint = (env.ONRAMP_API_URL ?? '').trim();
	const response = await fetchImpl(endpoint, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${key}`,
			'content-type': 'application/json'
		},
		body: JSON.stringify({
			asset: 'USDC',
			network: 'base-sepolia',
			purchaseAmount: input.amountUsd,
			destinationAddress
		})
	});
	if (!response.ok) return { status: 'unavailable' };
	const body = await readJson(response);
	const redirectUrl = body?.redirectUrl;
	const reference = body?.reference ?? body?.id;
	if (
		typeof redirectUrl !== 'string' ||
		!isAllowedHttpEndpoint(redirectUrl) ||
		typeof reference !== 'string'
	) {
		return { status: 'unavailable' };
	}
	return { status: 'ready', redirectUrl, provider: 'coinbase', reference };
}
