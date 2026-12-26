// supabase/functions/stripe-connect/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { handleStripeConnect } from './handler.ts';

const REST = { url: 'https://supabase.test', serviceKey: 'service-role-key' };
const USER_ID = '11111111-1111-4111-8111-111111111111';
const CONNECT_ENV = {
	STRIPE_CONNECT_API_KEY: 'sk_test_connect_123',
	PUBLIC_PORCH_URL: 'https://staging.example.test'
};

Deno.test('stripe-connect stays quiet on GET and returns 503 on POST when unconfigured', async () => {
	const getRes = await handleStripeConnect(new Request('https://fn.test', { method: 'GET' }), {
		rest: REST,
		connectEnv: {},
		requireUserId: async () => USER_ID
	});
	assertEquals(getRes.status, 200);
	assertEquals(await getRes.json(), { status: 'not_set_up' });

	const postRes = await handleStripeConnect(new Request('https://fn.test', { method: 'POST' }), {
		rest: REST,
		connectEnv: {},
		requireUserId: async () => USER_ID
	});
	assertEquals(postRes.status, 503);
	assertEquals(await postRes.json(), { status: 'not_set_up' });
});

Deno.test('stripe-connect rejects live keys and unauthenticated callers', async () => {
	const livePost = await handleStripeConnect(new Request('https://fn.test', { method: 'POST' }), {
		rest: REST,
		connectEnv: {
			STRIPE_CONNECT_API_KEY: 'sk_live_forbidden',
			PUBLIC_PORCH_URL: 'https://staging.example.test'
		},
		requireUserId: async () => USER_ID
	});
	assertEquals(livePost.status, 400);
	assertEquals(await livePost.json(), { status: 'test_mode_only' });

	const unauth = await handleStripeConnect(new Request('https://fn.test', { method: 'GET' }), {
		rest: REST,
		connectEnv: CONNECT_ENV,
		requireUserId: async () => null
	});
	assertEquals(unauth.status, 401);
	assertEquals(await unauth.json(), { status: 'sign_in' });
});

Deno.test('stripe-connect blocks non-ORCID donors before calling Stripe', async () => {
	let stripeCalls = 0;
	const fetchImpl: typeof fetch = async (url) => {
		const target = String(url);
		if (target.startsWith('https://supabase.test/rest/v1/users')) {
			return new Response(
				JSON.stringify([{ id: USER_ID, role: 'donor', orcid_id: null, stripe_connect_account_id: null }]),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		stripeCalls += 1;
		return new Response('{}', { status: 200 });
	};

	const getRes = await handleStripeConnect(new Request('https://fn.test', { method: 'GET' }), {
		rest: REST,
		connectEnv: CONNECT_ENV,
		requireUserId: async () => USER_ID,
		fetchImpl
	});
	assertEquals(getRes.status, 200);
	assertEquals(await getRes.json(), { status: 'not_researcher' });

	const postRes = await handleStripeConnect(new Request('https://fn.test', { method: 'POST' }), {
		rest: REST,
		connectEnv: CONNECT_ENV,
		requireUserId: async () => USER_ID,
		fetchImpl
	});
	assertEquals(postRes.status, 403);
	assertEquals(await postRes.json(), { status: 'not_researcher' });
	assertEquals(stripeCalls, 0);
});

Deno.test('stripe-connect creates Express account, persists canonically, and returns onboarding link without leaking acct id', async () => {
	const seen: { url: string; method: string; idempotencyKey: string | null; body: string }[] = [];
	const fetchImpl: typeof fetch = async (url, init) => {
		const target = String(url);
		const headers = new Headers(init?.headers);
		seen.push({
			url: target,
			method: init?.method ?? 'GET',
			idempotencyKey: headers.get('idempotency-key'),
			body: String(init?.body ?? '')
		});
		if (target.startsWith('https://supabase.test/rest/v1/users')) {
			return new Response(
				JSON.stringify([
					{
						id: USER_ID,
						role: 'researcher',
						orcid_id: '0000-0002-1825-0097',
						stripe_connect_account_id: null
					}
				]),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.stripe.com/v1/accounts') {
			return new Response(JSON.stringify({ id: 'acct_testnew1234' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		if (target === 'https://supabase.test/rest/v1/rpc/save_researcher_connect_account') {
			// Simulate concurrent save returning the already-stored canonical id.
			return new Response(JSON.stringify('acct_testcanonical99'), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		if (target === 'https://api.stripe.com/v1/account_links') {
			return new Response(
				JSON.stringify({ url: 'https://connect.stripe.com/setup/e/acct_testcanonical99/abc' }),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response('unexpected', { status: 500 });
	};

	const response = await handleStripeConnect(new Request('https://fn.test', { method: 'POST' }), {
		rest: REST,
		connectEnv: CONNECT_ENV,
		requireUserId: async () => USER_ID,
		fetchImpl
	});
	assertEquals(response.status, 200);
	const body = (await response.json()) as Record<string, unknown>;
	assertEquals(body, {
		status: 'ready',
		flow: 'onboarding',
		redirectUrl: 'https://connect.stripe.com/setup/e/acct_testcanonical99/abc'
	});
	assertEquals('accountId' in body, false);
	assertEquals(seen[1]?.idempotencyKey, `stoa-connect-v1-${USER_ID}`);
	const linkParams = new URLSearchParams(seen[3]?.body);
	assertEquals(linkParams.get('account'), 'acct_testcanonical99');
	assertEquals(linkParams.get('return_url'), 'https://staging.example.test/dashboard?payouts=return');
	assertEquals(linkParams.get('refresh_url'), 'https://staging.example.test/dashboard?payouts=refresh');
});

Deno.test('stripe-connect returns ready status on GET and Express login link on POST for fully verified accounts', async () => {
	const fetchImpl: typeof fetch = async (url, init) => {
		const target = String(url);
		if (target.startsWith('https://supabase.test/rest/v1/users')) {
			return new Response(
				JSON.stringify([
					{
						id: USER_ID,
						role: 'researcher',
						orcid_id: '0000-0002-1825-0097',
						stripe_connect_account_id: 'acct_ready5678'
					}
				]),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.stripe.com/v1/accounts/acct_ready5678' && (init?.method ?? 'GET') === 'GET') {
			return new Response(
				JSON.stringify({
					id: 'acct_ready5678',
					payouts_enabled: true,
					details_submitted: true,
					capabilities: { transfers: 'active' },
					requirements: { disabled_reason: null, currently_due: [], past_due: [], errors: [] }
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.stripe.com/v1/accounts/acct_ready5678/login_links') {
			return new Response(JSON.stringify({ url: 'https://connect.stripe.com/express/login_123' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		return new Response('unexpected', { status: 500 });
	};

	const getRes = await handleStripeConnect(new Request('https://fn.test', { method: 'GET' }), {
		rest: REST,
		connectEnv: CONNECT_ENV,
		requireUserId: async () => USER_ID,
		fetchImpl
	});
	assertEquals(getRes.status, 200);
	assertEquals(await getRes.json(), { status: 'ready' });

	const postRes = await handleStripeConnect(new Request('https://fn.test', { method: 'POST' }), {
		rest: REST,
		connectEnv: CONNECT_ENV,
		requireUserId: async () => USER_ID,
		fetchImpl
	});
	assertEquals(postRes.status, 200);
	assertEquals(await postRes.json(), {
		status: 'ready',
		flow: 'dashboard',
		redirectUrl: 'https://connect.stripe.com/express/login_123'
	});
});
