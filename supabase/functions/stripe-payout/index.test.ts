// supabase/functions/stripe-payout/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { signStripePayload } from '../_shared/vendor/fiat/stripeSignature.ts';
import { handleStripePayoutWebhook } from './handler.ts';

const SECRET = 'whsec_test_payout_unit';
const REST = { url: 'https://supabase.test', serviceKey: 'service-role-key' };
const NOW = 1_700_000_000;
const PAYOUT_ID = '44444444-4444-4444-8444-444444444444';

function payoutEvent(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify({
		id: 'evt_payout_001',
		object: 'event',
		type: 'payout.paid',
		livemode: false,
		data: {
			object: {
				id: 'po_1TestPayout001',
				object: 'payout',
				metadata: { stoa_payout_id: PAYOUT_ID }
			}
		},
		...overrides
	});
}

Deno.test('stripe-payout returns 503 when unconfigured and 400 on bad signature', async () => {
	const body = payoutEvent();
	const unconfigured = await handleStripePayoutWebhook(
		new Request('https://fn.test', { method: 'POST', body }),
		{ rest: REST, webhookSecret: null, nowSeconds: () => NOW }
	);
	assertEquals(unconfigured.status, 503);
	assertEquals(await unconfigured.json(), { status: 'not_set_up' });

	const badSig = await handleStripePayoutWebhook(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'stripe-signature': 't=1700000000,v1=deadbeef' },
			body
		}),
		{ rest: REST, webhookSecret: SECRET, nowSeconds: () => NOW }
	);
	assertEquals(badSig.status, 400);
	assertEquals(await badSig.json(), { status: 'invalid_signature' });
});

Deno.test('stripe-payout forwards signed payout.paid event to apply_test_payout_event RPC', async () => {
	const body = payoutEvent();
	const sig = await signStripePayload(SECRET, body, NOW);
	let rpcBody: Record<string, unknown> | null = null;

	const response = await handleStripePayoutWebhook(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'stripe-signature': sig },
			body
		}),
		{
			rest: REST,
			webhookSecret: SECRET,
			nowSeconds: () => NOW,
			fetchImpl: async (_url, init) => {
				rpcBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
				return new Response(JSON.stringify('applied'), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
		}
	);
	assertEquals(response.status, 200);
	assertEquals(await response.json(), { status: 'applied' });
	assertEquals(rpcBody, {
		p_event_id: 'evt_payout_001',
		p_event_type: 'payout.paid',
		p_payout_id: PAYOUT_ID,
		p_stripe_payout_id: 'po_1TestPayout001',
		p_next_status: 'paid'
	});
});

Deno.test('stripe-payout returns 502 on unexpected RPC result instead of silently ignoring', async () => {
	const body = payoutEvent({ id: 'evt_payout_bad_rpc' });
	const sig = await signStripePayload(SECRET, body, NOW);

	const response = await handleStripePayoutWebhook(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'stripe-signature': sig },
			body
		}),
		{
			rest: REST,
			webhookSecret: SECRET,
			nowSeconds: () => NOW,
			fetchImpl: async () =>
				new Response(JSON.stringify({ unexpected: true }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
		}
	);
	assertEquals(response.status, 502);
	const payload = (await response.json()) as { status?: string };
	assertEquals(payload.status, 'ledger_failed');
});
