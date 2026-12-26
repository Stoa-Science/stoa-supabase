// supabase/functions/stripe-checkout-webhook/handler.ts
import {
	handleStripeCheckout,
	type CheckoutConsumeInput
} from '../_shared/vendor/fiat/stripeCheckout.ts';
import { serviceHeaders } from '../_shared/admin.ts';
import { json, readRawBodyBounded } from '../_shared/http.ts';

export interface StripeCheckoutWebhookDeps {
	rest: { url: string; serviceKey: string } | null;
	webhookSecret: string | null;
	nowSeconds?: () => number;
	fetchImpl?: typeof fetch;
}

export async function handleStripeCheckoutWebhook(
	request: Request,
	deps: StripeCheckoutWebhookDeps
): Promise<Response> {
	if (request.method === 'OPTIONS') return json({ status: 'ok' });
	if (request.method !== 'POST') return json({ status: 'method_not_allowed' }, 405);

	if (!deps.webhookSecret || !deps.rest) return json({ status: 'not_set_up' }, 503);

	const rawBody = await readRawBodyBounded(request, 100_000);
	if (rawBody == null) return json({ status: 'invalid_payload' }, 400);

	const fetchImpl = deps.fetchImpl ?? fetch;
	const nowSeconds = deps.nowSeconds ? deps.nowSeconds() : Math.floor(Date.now() / 1000);
	const rest = deps.rest;

	try {
		const outcome = await handleStripeCheckout({
			rawBody,
			signatureHeader: request.headers.get('stripe-signature'),
			webhookSecret: deps.webhookSecret,
			nowSeconds,
			store: {
				async consume(input: CheckoutConsumeInput) {
					const response = await fetchImpl(`${rest.url}/rest/v1/rpc/apply_test_checkout_event`, {
						method: 'POST',
						headers: serviceHeaders(rest.serviceKey),
						body: JSON.stringify({
							p_event_id: input.eventId,
							p_event_type: input.eventType,
							p_onramp_reference: input.onrampReference,
							p_gift_kind: input.giftKind,
							p_next_status: input.nextStatus
						})
					});
					if (!response.ok) {
						console.error('checkout ledger rejected the event');
						throw new Error('checkout ledger failed');
					}
					const body = (await response.json()) as unknown;
					if (
						body === 'duplicate' ||
						body === 'applied' ||
						body === 'ignored' ||
						body === 'missing'
					) {
						return body;
					}
					console.error('checkout ledger returned an unexpected outcome');
					throw new Error('checkout ledger returned unexpected outcome');
				}
			}
		});
		return json(outcome.body, outcome.status);
	} catch (error) {
		console.error(error instanceof Error ? error.message : 'checkout ledger failed');
		return json(
			{
				status: 'ledger_failed',
				error: 'The checkout ledger could not record this event.'
			},
			502
		);
	}
}
