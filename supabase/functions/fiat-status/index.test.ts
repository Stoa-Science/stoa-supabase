// supabase/functions/fiat-status/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { handleFiatStatus } from './handler.ts';

function makeRequest(method = 'GET'): Request {
	return new Request('https://functions.stoa.test/fiat-status', { method });
}

Deno.test('fiat-status handles OPTIONS preflight and rejects unsupported methods', async () => {
	const optionsRes = handleFiatStatus(makeRequest('OPTIONS'), {});
	assertEquals(optionsRes.status, 200);
	assertEquals(await optionsRes.json(), { status: 'ok' });

	const putRes = handleFiatStatus(makeRequest('PUT'), {});
	assertEquals(putRes.status, 405);
	assertEquals(await putRes.json(), { status: 'method_not_allowed' });
});

Deno.test('fiat-status stays quiet when unset', async () => {
	const res = handleFiatStatus(makeRequest('GET'), {});
	assertEquals(res.status, 200);
	assertEquals(await res.json(), {
		onramp: 'not_set_up',
		paymaster: 'not_set_up'
	});
});

Deno.test('fiat-status reports ready for test-mode Stripe and Base Sepolia paymaster without leaking secrets', async () => {
	const res = handleFiatStatus(makeRequest('POST'), {
		ONRAMP_PROVIDER: 'stripe',
		ONRAMP_API_KEY: 'sk_test_stoa_123',
		ONRAMP_API_URL: 'https://stripe.test/v1/checkout/sessions',
		ONRAMP_NETWORK: 'base-sepolia',
		ONRAMP_SUCCESS_URL: 'https://porch.example.test/thanks',
		ONRAMP_CANCEL_URL: 'https://porch.example.test/cancel',
		PAYMASTER_URL: 'https://paymaster.example.test/rpc',
		PAYMASTER_POLICY_ID: 'policy_secret_42',
		PAYMASTER_CHAIN_ID: '84532'
	});
	assertEquals(res.status, 200);
	const raw = await res.text();
	assertEquals(JSON.parse(raw), { onramp: 'ready', paymaster: 'ready' });
	assertEquals(raw.includes('sk_test_stoa_123'), false);
	assertEquals(raw.includes('paymaster.example.test'), false);
	assertEquals(raw.includes('policy_secret_42'), false);
});

Deno.test('fiat-status refuses live Stripe keys and mainnet chain ids', async () => {
	const res = handleFiatStatus(makeRequest('GET'), {
		ONRAMP_PROVIDER: 'stripe',
		ONRAMP_API_KEY: 'sk_live_blocked',
		ONRAMP_NETWORK: 'base',
		ONRAMP_SUCCESS_URL: 'https://porch.example.test/thanks',
		ONRAMP_CANCEL_URL: 'https://porch.example.test/cancel',
		PAYMASTER_URL: 'https://paymaster.example.test/rpc',
		PAYMASTER_POLICY_ID: 'policy_1',
		PAYMASTER_CHAIN_ID: '8453'
	});
	assertEquals(res.status, 200);
	assertEquals(await res.json(), {
		onramp: 'not_set_up',
		paymaster: 'not_set_up'
	});
});
