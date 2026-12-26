// Vendored copy of packages/fiat/src/stripePayout.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/fiat/src/stripePayout.ts

import { verifyStripeSignature } from './stripeSignature.ts';

export type PayoutProgress = 'pending' | 'processing' | 'paid' | 'failed';

export interface ConsumeInput {
	eventId: string;
	eventType: string;
	payoutId: string | null;
	stripePayoutId: string | null;
	nextStatus: 'paid' | 'failed' | null;
}

export interface PayoutStore {
	consume(input: ConsumeInput): Promise<'duplicate' | 'applied' | 'ignored' | 'missing'>;
}

export interface WebhookResult {
	status: number;
	body: { status: string };
}

interface StripeEvent {
	id?: unknown;
	type?: unknown;
	livemode?: unknown;
	data?: {
		object?: {
			id?: unknown;
			metadata?: { stoa_payout_id?: unknown };
		};
	};
}

const PAYOUT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function result(status: number, code: string): WebhookResult {
	return { status, body: { status: code } };
}

/**
 * Handle one Stripe Connect payout webhook. Live mode is rejected.
 * A missing webhook secret is a clear not-set-up state, not a crash.
 */
export async function handleStripePayout(input: {
	rawBody: string;
	signatureHeader: string | null;
	webhookSecret: string | null;
	nowSeconds: number;
	store: PayoutStore;
}): Promise<WebhookResult> {
	if (!input.webhookSecret) return result(503, 'not_set_up');
	if (!input.signatureHeader) return result(400, 'invalid_signature');
	const valid = await verifyStripeSignature(
		input.webhookSecret,
		input.rawBody,
		input.signatureHeader,
		input.nowSeconds
	);
	if (!valid) return result(400, 'invalid_signature');

	let event: StripeEvent;
	try {
		event = JSON.parse(input.rawBody) as StripeEvent;
	} catch {
		return result(400, 'invalid_payload');
	}
	if (event.livemode === true) return result(400, 'live_mode_rejected');
	if (
		typeof event.id !== 'string' ||
		typeof event.type !== 'string' ||
		event.id.length < 3 ||
		event.id.length > 200 ||
		event.type.length === 0 ||
		event.type.length > 120
	) {
		return result(400, 'invalid_payload');
	}

	const paid = event.type === 'payout.paid';
	const failed = event.type === 'payout.failed';
	const actionable = paid || failed;
	const rawPayoutId = event.data?.object?.metadata?.stoa_payout_id;
	const payoutId = typeof rawPayoutId === 'string' ? rawPayoutId : null;
	const rawStripeId = event.data?.object?.id;
	const stripePayoutId =
		typeof rawStripeId === 'string' && rawStripeId.length > 0 && rawStripeId.length <= 200
			? rawStripeId
			: null;

	if (actionable && (payoutId == null || !PAYOUT_ID.test(payoutId))) {
		const ignored = await input.store.consume({
			eventId: event.id,
			eventType: event.type,
			payoutId: null,
			stripePayoutId: null,
			nextStatus: null
		});
		return result(200, ignored === 'duplicate' ? 'duplicate' : 'ignored');
	}

	const outcome = await input.store.consume({
		eventId: event.id,
		eventType: event.type,
		payoutId: actionable ? payoutId : null,
		stripePayoutId: actionable ? stripePayoutId : null,
		nextStatus: paid ? 'paid' : failed ? 'failed' : null
	});
	if (outcome === 'duplicate') return result(200, 'duplicate');
	if (outcome === 'missing') return result(422, 'missing_payout');
	if (outcome === 'applied') return result(200, 'applied');
	return result(200, 'ignored');
}

export function memoryPayoutStore(
	initial: Record<string, { status: PayoutProgress }> = {}
): PayoutStore & { payouts: Map<string, { status: PayoutProgress; stripePayoutId: string | null }> } {
	const events = new Set<string>();
	const payouts = new Map<string, { status: PayoutProgress; stripePayoutId: string | null }>(
		Object.entries(initial).map(([id, row]) => [id, { status: row.status, stripePayoutId: null }])
	);
	return {
		payouts,
		async consume(input) {
			if (events.has(input.eventId)) return 'duplicate';
			events.add(input.eventId);
			if (!input.nextStatus || !input.payoutId) return 'ignored';
			const row = payouts.get(input.payoutId);
			if (!row) {
				events.delete(input.eventId);
				return 'missing';
			}
			if (row.status === 'paid' || row.status === 'failed') return 'ignored';
			if (row.status !== 'pending' && row.status !== 'processing') return 'ignored';
			row.status = input.nextStatus;
			row.stripePayoutId = input.stripePayoutId;
			return 'applied';
		}
	};
}
