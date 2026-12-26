// supabase/functions/fiat-onramp/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { handleFiatOnramp } from './handler.ts';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const ESCROW_ADDRESS = '0x1111111111111111111111111111111111111111';

const STRIPE_ENV = {
	ONRAMP_PROVIDER: 'stripe',
	ONRAMP_API_KEY: 'sk_test_stoa_123',
	ONRAMP_API_URL: 'https://stripe.test/v1/checkout/sessions',
	ONRAMP_NETWORK: 'base-sepolia',
	ONRAMP_SUCCESS_URL: 'https://porch.example.test/projects?thanks=1',
	ONRAMP_CANCEL_URL: 'https://porch.example.test/projects'
};

function makeRequest(body: unknown, method = 'POST'): Request {
	return new Request('https://functions.stoa.test/fiat-onramp', {
		method,
		headers: { 'content-type': 'application/json' },
		body: method === 'POST' ? JSON.stringify(body) : undefined
	});
}

Deno.test('fiat-onramp handles OPTIONS, rejects GET, and returns 503 when rest or onramp env is unset', async () => {
	const optionsRes = await handleFiatOnramp(makeRequest(null, 'OPTIONS'), {
		rest: null,
		onrampEnv: {},
		requireUserId: async () => USER_ID
	});
	assertEquals(optionsRes.status, 200);

	const getRes = await handleFiatOnramp(makeRequest(null, 'GET'), {
		rest: null,
		onrampEnv: {},
		requireUserId: async () => USER_ID
	});
	assertEquals(getRes.status, 405);

	const noRestRes = await handleFiatOnramp(
		makeRequest({ project_id: PROJECT_ID, amount_usd: '25.00' }),
		{
			rest: null,
			onrampEnv: STRIPE_ENV,
			requireUserId: async () => USER_ID
		}
	);
	assertEquals(noRestRes.status, 503);
	assertEquals(await noRestRes.json(), { status: 'not_set_up' });

	const noOnrampRes = await handleFiatOnramp(
		makeRequest({ project_id: PROJECT_ID, amount_usd: '25.00' }),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: {},
			requireUserId: async () => USER_ID
		}
	);
	assertEquals(noOnrampRes.status, 503);
	assertEquals(await noOnrampRes.json(), { status: 'not_set_up' });
});

Deno.test('fiat-onramp validates payload, amount, test-mode key, mainnet guard, and auth', async () => {
	const baseDeps = {
		rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
		onrampEnv: STRIPE_ENV,
		requireUserId: async () => USER_ID
	};

	const badId = await handleFiatOnramp(
		makeRequest({ project_id: 'not-a-uuid', amount_usd: '10.00' }),
		baseDeps
	);
	assertEquals(badId.status, 400);
	assertEquals(await badId.json(), { status: 'invalid_payload' });

	const badAmount = await handleFiatOnramp(
		makeRequest({ project_id: PROJECT_ID, amount_usd: '-5.00' }),
		baseDeps
	);
	assertEquals(badAmount.status, 400);
	assertEquals(await badAmount.json(), { status: 'invalid_amount' });

	const liveKey = await handleFiatOnramp(
		makeRequest({ project_id: PROJECT_ID, amount_usd: '10.00' }),
		{ ...baseDeps, onrampEnv: { ...STRIPE_ENV, ONRAMP_API_KEY: 'sk_live_blocked' } }
	);
	assertEquals(liveKey.status, 400);
	assertEquals(await liveKey.json(), { status: 'test_mode_only' });

	const mainnet = await handleFiatOnramp(
		makeRequest({ project_id: PROJECT_ID, amount_usd: '10.00' }),
		{ ...baseDeps, onrampEnv: { ...STRIPE_ENV, ONRAMP_NETWORK: 'base' } }
	);
	assertEquals(mainnet.status, 400);
	assertEquals(await mainnet.json(), { status: 'refused' });

	const unauth = await handleFiatOnramp(
		makeRequest({ project_id: PROJECT_ID, amount_usd: '10.00' }),
		{ ...baseDeps, requireUserId: async () => null }
	);
	assertEquals(unauth.status, 401);
	assertEquals(await unauth.json(), { status: 'sign_in' });
});

Deno.test('fiat-onramp rejects projects that are not open or lack an escrow contract', async () => {
	const makeFetch = (rows: unknown[]): typeof fetch => async () =>
		new Response(JSON.stringify(rows), { status: 200 });

	const draftRes = await handleFiatOnramp(
		makeRequest({ project_id: PROJECT_ID, amount_usd: '25.00' }),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: STRIPE_ENV,
			requireUserId: async () => USER_ID,
			fetchImpl: makeFetch([{ status: 'draft', escrow_contract_address: ESCROW_ADDRESS }])
		}
	);
	assertEquals(draftRes.status, 409);
	assertEquals(await draftRes.json(), { status: 'not_open' });

	const noEscrowRes = await handleFiatOnramp(
		makeRequest({ project_id: PROJECT_ID, amount_usd: '25.00' }),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: STRIPE_ENV,
			requireUserId: async () => USER_ID,
			fetchImpl: makeFetch([{ status: 'active', escrow_contract_address: null }])
		}
	);
	assertEquals(noEscrowRes.status, 409);
	assertEquals(await noEscrowRes.json(), { status: 'not_open' });
});

Deno.test('fiat-onramp records 90/5/5 pending donation and returns Stripe redirectUrl', async () => {
	let stripeBody = '';
	const insertedDonations: Record<string, unknown>[] = [];

	const mockFetch: typeof fetch = async (input, init) => {
		const url = String(input);
		if (url.includes(`/rest/v1/projects?id=eq.${PROJECT_ID}`)) {
			return new Response(
				JSON.stringify([{ status: 'open_foundation', escrow_contract_address: ESCROW_ADDRESS }]),
				{ status: 200 }
			);
		}
		if (url === STRIPE_ENV.ONRAMP_API_URL) {
			stripeBody = String(init?.body ?? '');
			return new Response(
				JSON.stringify({
					id: 'cs_test_proj_1',
					url: 'https://checkout.stripe.com/c/pay/cs_test_proj_1'
				}),
				{ status: 200 }
			);
		}
		if (url.endsWith('/rest/v1/donations')) {
			insertedDonations.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
			return new Response('', { status: 201 });
		}
		return new Response('not found', { status: 404 });
	};

	const res = await handleFiatOnramp(
		makeRequest({
			project_id: PROJECT_ID,
			amount_usd: '100.00',
			cover_processing_fee: true,
			show_name: true
		}),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: STRIPE_ENV,
			requireUserId: async () => USER_ID,
			fetchImpl: mockFetch
		}
	);

	assertEquals(res.status, 200);
	assertEquals(await res.json(), {
		status: 'ready',
		redirectUrl: 'https://checkout.stripe.com/c/pay/cs_test_proj_1'
	});
	assertEquals(stripeBody.includes('metadata%5Bproject_id%5D=' + PROJECT_ID), true);
	assertEquals(insertedDonations.length, 1);
	const row = insertedDonations[0];
	assertEquals(row.project_id, PROJECT_ID);
	assertEquals(row.donor_id, USER_ID);
	assertEquals(row.amount_usd, '100.00');
	assertEquals(row.amount_usdc_base, '100000000');
	assertEquals(row.project_share_base, '90000000');
	assertEquals(row.discipline_share_base, '5000000');
	assertEquals(row.treasury_share_base, '5000000');
	assertEquals(row.fee_covered_by_donor, true);
	assertEquals(row.show_name, true);
	assertEquals(row.onramp_reference, 'cs_test_proj_1');
	assertEquals(row.status, 'pending');
});

Deno.test('fiat-onramp returns 502 when recording the donation row fails', async () => {
	const mockFetch: typeof fetch = async (input) => {
		const url = String(input);
		if (url.includes('/rest/v1/projects')) {
			return new Response(
				JSON.stringify([{ status: 'active', escrow_contract_address: ESCROW_ADDRESS }]),
				{ status: 200 }
			);
		}
		if (url === STRIPE_ENV.ONRAMP_API_URL) {
			return new Response(
				JSON.stringify({
					id: 'cs_test_proj_2',
					url: 'https://checkout.stripe.com/c/pay/cs_test_proj_2'
				}),
				{ status: 200 }
			);
		}
		return new Response('db error', { status: 500 });
	};

	const res = await handleFiatOnramp(
		makeRequest({ project_id: PROJECT_ID, amount_usd: '10.00' }),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: STRIPE_ENV,
			requireUserId: async () => USER_ID,
			fetchImpl: mockFetch
		}
	);
	assertEquals(res.status, 502);
	assertEquals(await res.json(), { status: 'unavailable' });
});
