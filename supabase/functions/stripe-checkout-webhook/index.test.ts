// supabase/functions/stripe-checkout-webhook/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { signStripePayload } from '../_shared/vendor/fiat/stripeSignature.ts';
import { handleStripeCheckoutWebhook } from './handler.ts';

const SECRET = 'whsec_test_checkout_stoa';
const NOW = 1_700_000_000;
const SESSION_ID = 'cs_test_a1B2c3D4e5F6g7H8';

async function makeSignedRequest(body: string, signature?: string | null): Promise<Request> {
	const header = signature === undefined ? await signStripePayload(SECRET, body, NOW) : signature;
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	if (header !== null) headers['stripe-signature'] = header;
	return new Request('https://functions.stoa.test/stripe-checkout-webhook', {
		method: 'POST',
		headers,
		body
	});
}

Deno.test('stripe-checkout-webhook returns 503 when signing secret is unset', async () => {
	const res = await handleStripeCheckoutWebhook(
		await makeSignedRequest(JSON.stringify({ id: 'evt_test_1', type: 'checkout.session.completed' })),
		{
			rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
			webhookSecret: null,
			nowSeconds: () => NOW
		}
	);
	assertEquals(res.status, 503);
	assertEquals(await res.json(), { status: 'not_set_up' });
});

Deno.test('stripe-checkout-webhook rejects missing signature and live-mode events', async () => {
	const liveBody = JSON.stringify({
		id: 'evt_live_1',
		type: 'checkout.session.completed',
		livemode: true,
		data: { object: { id: 'cs_live_1234567890', payment_status: 'paid' } }
	});

	const missingSig = await handleStripeCheckoutWebhook(await makeSignedRequest(liveBody, null), {
		rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
		webhookSecret: SECRET,
		nowSeconds: () => NOW
	});
	assertEquals(missingSig.status, 400);
	assertEquals(await missingSig.json(), { status: 'invalid_signature' });

	let rpcCalls = 0;
	const liveRes = await handleStripeCheckoutWebhook(await makeSignedRequest(liveBody), {
		rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
		webhookSecret: SECRET,
		nowSeconds: () => NOW,
		fetchImpl: async () => {
			rpcCalls += 1;
			return new Response(JSON.stringify('applied'), { status: 200 });
		}
	});
	assertEquals(liveRes.status, 400);
	assertEquals(await liveRes.json(), { status: 'live_mode_rejected' });
	assertEquals(rpcCalls, 0);
});

Deno.test('stripe-checkout-webhook forwards paid field pool checkout to RPC and returns applied', async () => {
	let rpcBody: Record<string, unknown> = {};
	const eventBody = JSON.stringify({
		id: 'evt_test_pool_paid',
		type: 'checkout.session.completed',
		livemode: false,
		data: {
			object: {
				id: SESSION_ID,
				payment_status: 'paid',
				metadata: { gift_kind: 'field_pool', field_id: '11111111-1111-4111-8111-111111111111' }
			}
		}
	});

	const res = await handleStripeCheckoutWebhook(await makeSignedRequest(eventBody), {
		rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
		webhookSecret: SECRET,
		nowSeconds: () => NOW,
		fetchImpl: async (input, init) => {
			assertEquals(String(input), 'https://db.stoa.test/rest/v1/rpc/apply_test_checkout_event');
			rpcBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
			return new Response(JSON.stringify('applied'), { status: 200 });
		}
	});

	assertEquals(res.status, 200);
	assertEquals(await res.json(), { status: 'applied' });
	assertEquals(rpcBody, {
		p_event_id: 'evt_test_pool_paid',
		p_event_type: 'checkout.session.completed',
		p_onramp_reference: SESSION_ID,
		p_gift_kind: 'field_pool',
		p_next_status: 'escrowed'
	});
});

Deno.test('stripe-checkout-webhook returns 422 on missing gift and 502 on unexpected RPC outcome', async () => {
	const eventBody = JSON.stringify({
		id: 'evt_test_missing',
		type: 'checkout.session.expired',
		livemode: false,
		data: {
			object: {
				id: SESSION_ID,
				payment_status: 'unpaid',
				metadata: { project_id: '22222222-2222-4222-8222-222222222222' }
			}
		}
	});

	const missingRes = await handleStripeCheckoutWebhook(await makeSignedRequest(eventBody), {
		rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
		webhookSecret: SECRET,
		nowSeconds: () => NOW,
		fetchImpl: async () => new Response(JSON.stringify('missing'), { status: 200 })
	});
	assertEquals(missingRes.status, 422);
	assertEquals(await missingRes.json(), { status: 'missing_gift' });

	const unexpectedRes = await handleStripeCheckoutWebhook(await makeSignedRequest(eventBody), {
		rest: { url: 'https://db.stoa.test', serviceKey: 'service-key' },
		webhookSecret: SECRET,
		nowSeconds: () => NOW,
		fetchImpl: async () => new Response(JSON.stringify('mystery'), { status: 200 })
	});
	assertEquals(unexpectedRes.status, 502);
	assertEquals((await unexpectedRes.json()).status, 'ledger_failed');
});
