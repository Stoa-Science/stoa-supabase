// supabase/functions/field-pool-onramp/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { handleFieldPoolOnramp } from './handler.ts';

const FIELD_ID = '11111111-1111-4111-8111-111111111111';
const SUBFIELD_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_FIELD_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';

const STRIPE_ENV = {
	ONRAMP_PROVIDER: 'stripe',
	ONRAMP_API_KEY: 'sk_test_stoa_123',
	ONRAMP_API_URL: 'https://stripe.test/v1/checkout/sessions',
	ONRAMP_NETWORK: 'base-sepolia',
	ONRAMP_SUCCESS_URL: 'https://staging.example.test/pools?thanks=1',
	ONRAMP_CANCEL_URL: 'https://staging.example.test/pools'
};

function makeRequest(body: unknown, method = 'POST'): Request {
	return new Request('https://functions.stoa.test/field-pool-onramp', {
		method,
		headers: { 'content-type': 'application/json' },
		body: method === 'POST' ? JSON.stringify(body) : undefined
	});
}

Deno.test('field-pool-onramp requires authentication before exposing provider status', async () => {
	const res = await handleFieldPoolOnramp(
		makeRequest({ field_id: FIELD_ID, amount_usd: '25.00' }),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: {},
			escrowAddress: '',
			requireUserId: async () => null
		}
	);
	assertEquals(res.status, 401);
	assertEquals(await res.json(), { status: 'sign_in' });
});

Deno.test('field-pool-onramp stays quiet with 503 when onramp env is unset', async () => {
	const res = await handleFieldPoolOnramp(
		makeRequest({ field_id: FIELD_ID, amount_usd: '25.00' }),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: {},
			escrowAddress: '',
			requireUserId: async () => USER_ID
		}
	);
	assertEquals(res.status, 503);
	assertEquals(await res.json(), { status: 'not_set_up' });
});

Deno.test('field-pool-onramp rejects mismatched subfield under a different field', async () => {
	const mockFetch: typeof fetch = async (input) => {
		const url = String(input);
		if (url.includes(FIELD_ID)) {
			return new Response(JSON.stringify([{ id: FIELD_ID, level: 'field', parent_id: null }]), {
				status: 200
			});
		}
		if (url.includes(SUBFIELD_ID)) {
			return new Response(
				JSON.stringify([{ id: SUBFIELD_ID, level: 'subfield', parent_id: OTHER_FIELD_ID }]),
				{ status: 200 }
			);
		}
		return new Response('[]', { status: 200 });
	};

	const res = await handleFieldPoolOnramp(
		makeRequest({ field_id: FIELD_ID, subfield_id: SUBFIELD_ID, amount_usd: '20.00' }),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: STRIPE_ENV,
			escrowAddress: '',
			requireUserId: async () => USER_ID,
			fetchImpl: mockFetch
		}
	);
	assertEquals(res.status, 400);
	assertEquals(await res.json(), { status: 'invalid_field' });
});

Deno.test('field-pool-onramp records 95%/5% pending gift and returns Stripe redirectUrl', async () => {
	let stripeBody = '';
	const insertedGifts: Record<string, unknown>[] = [];

	const mockFetch: typeof fetch = async (input, init) => {
		const url = String(input);
		if (url.includes(`/rest/v1/taxonomy_nodes?id=eq.${FIELD_ID}`)) {
			return new Response(JSON.stringify([{ id: FIELD_ID, level: 'field', parent_id: null }]), {
				status: 200
			});
		}
		if (url.includes(`/rest/v1/taxonomy_nodes?id=eq.${SUBFIELD_ID}`)) {
			return new Response(
				JSON.stringify([{ id: SUBFIELD_ID, level: 'subfield', parent_id: FIELD_ID }]),
				{ status: 200 }
			);
		}
		if (url === STRIPE_ENV.ONRAMP_API_URL) {
			stripeBody = String(init?.body ?? '');
			return new Response(
				JSON.stringify({ id: 'cs_test_pool_1', url: 'https://checkout.stripe.com/c/pay/cs_test_pool_1' }),
				{ status: 200 }
			);
		}
		if (url.endsWith('/rest/v1/field_pool_gifts')) {
			insertedGifts.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
			return new Response('', { status: 201 });
		}
		return new Response('not found', { status: 404 });
	};

	const res = await handleFieldPoolOnramp(
		makeRequest({
			field_id: FIELD_ID.toUpperCase(),
			subfield_id: SUBFIELD_ID.toUpperCase(),
			amount_usd: '20.00',
			cover_processing_fee: true,
			show_name: true
		}),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: STRIPE_ENV,
			escrowAddress: '',
			requireUserId: async () => USER_ID,
			fetchImpl: mockFetch
		}
	);

	assertEquals(res.status, 200);
	assertEquals(await res.json(), {
		status: 'ready',
		redirectUrl: 'https://checkout.stripe.com/c/pay/cs_test_pool_1'
	});
	assertEquals(stripeBody.includes('metadata%5Bfield_id%5D=' + FIELD_ID), true);
	assertEquals(stripeBody.includes('metadata%5Bsubfield_id%5D=' + SUBFIELD_ID), true);
	const insertedGift = insertedGifts[0];
	assertEquals(insertedGift?.field_id, FIELD_ID);
	assertEquals(insertedGift?.subfield_id, SUBFIELD_ID);
	assertEquals(insertedGift?.pool_share_base, '19000000');
	assertEquals(insertedGift?.treasury_share_base, '1000000');
	assertEquals(insertedGift?.show_name, true);
	assertEquals(insertedGift?.status, 'pending');
});

Deno.test('field-pool-onramp requires FIELD_POOL_ESCROW_ADDRESS when provider is coinbase', async () => {
	const res = await handleFieldPoolOnramp(
		makeRequest({ field_id: FIELD_ID, amount_usd: '15.00' }),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			onrampEnv: {
				ONRAMP_PROVIDER: 'coinbase',
				ONRAMP_API_KEY: 'cb_test_123',
				ONRAMP_API_URL: 'https://coinbase.test/onramp',
				ONRAMP_NETWORK: 'base-sepolia'
			},
			escrowAddress: '',
			requireUserId: async () => USER_ID
		}
	);
	assertEquals(res.status, 503);
	assertEquals(await res.json(), { status: 'not_set_up' });
});
