// Vendored copy of packages/fiat/src/stripeCheckout.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/fiat/src/stripeCheckout.ts

import { verifyStripeSignature } from './stripeSignature.ts';
import type { WebhookResult } from './stripePayout.ts';

export type CheckoutGiftKind = 'field_pool' | 'project';
export type CheckoutProgress = 'pending' | 'escrowed' | 'cascaded' | 'refunded';

export interface CheckoutConsumeInput {
	eventId: string;
	eventType: string;
	onrampReference: string | null;
	giftKind: CheckoutGiftKind | null;
	nextStatus: 'escrowed' | 'refunded' | null;
}

export interface CheckoutStore {
	consume(input: CheckoutConsumeInput): Promise<'duplicate' | 'applied' | 'ignored' | 'missing'>;
}

interface StripeCheckoutEvent {
	id?: unknown;
	type?: unknown;
	livemode?: unknown;
	data?: {
		object?: {
			id?: unknown;
			payment_status?: unknown;
			metadata?: {
				gift_kind?: unknown;
				project_id?: unknown;
			};
		};
	};
}

const TEST_CHECKOUT_SESSION = /^cs_test_[A-Za-z0-9_]{8,200}$/;

function result(status: number, code: string): WebhookResult {
	return { status, body: { status: code } };
}

function readGiftKind(metadata: { gift_kind?: unknown; project_id?: unknown } | undefined): CheckoutGiftKind | null {
	if (!metadata) return null;
	if (metadata.gift_kind === 'field_pool') return 'field_pool';
	if (metadata.gift_kind === 'project') return 'project';
	if (typeof metadata.project_id === 'string' && metadata.project_id.trim().length > 0) {
		return 'project';
	}
	return null;
}

function nextStatusForEvent(
	eventType: string,
	paymentStatus: string | null
): 'escrowed' | 'refunded' | null {
	if (
		eventType === 'checkout.session.completed' ||
		eventType === 'checkout.session.async_payment_succeeded'
	) {
		return paymentStatus === 'paid' ? 'escrowed' : null;
	}
	if (
		eventType === 'checkout.session.expired' ||
		eventType === 'checkout.session.async_payment_failed'
	) {
		return 'refunded';
	}
	return null;
}

/**
 * Handle one Stripe Checkout settlement webhook. Test mode only: live mode
 * deliveries and live session identifiers are rejected.
 */
export async function handleStripeCheckout(input: {
	rawBody: string;
	signatureHeader: string | null;
	webhookSecret: string | null;
	nowSeconds: number;
	store: CheckoutStore;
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

	let event: StripeCheckoutEvent;
	try {
		event = JSON.parse(input.rawBody) as StripeCheckoutEvent;
	} catch {
		return result(400, 'invalid_payload');
	}
	if (event.livemode === true) return result(400, 'live_mode_rejected');
	if (
		typeof event.id !== 'string' ||
		typeof event.type !== 'string' ||
		event.id.length < 3 ||
		event.id.length > 200
	) {
		return result(400, 'invalid_payload');
	}

	const session = event.data?.object;
	const rawSessionId = typeof session?.id === 'string' ? session.id.trim() : null;
	if (rawSessionId && rawSessionId.startsWith('cs_live_')) {
		return result(400, 'live_mode_rejected');
	}

	const paymentStatus = typeof session?.payment_status === 'string' ? session.payment_status : null;
	const nextStatus = nextStatusForEvent(event.type, paymentStatus);
	const giftKind = readGiftKind(session?.metadata);

	if (nextStatus != null && (rawSessionId == null || !TEST_CHECKOUT_SESSION.test(rawSessionId))) {
		const ignored = await input.store.consume({
			eventId: event.id,
			eventType: event.type,
			onrampReference: null,
			giftKind: null,
			nextStatus: null
		});
		return result(200, ignored === 'duplicate' ? 'duplicate' : 'ignored');
	}

	const outcome = await input.store.consume({
		eventId: event.id,
		eventType: event.type,
		onrampReference: nextStatus ? rawSessionId : null,
		giftKind: nextStatus ? giftKind : null,
		nextStatus
	});
	if (outcome === 'duplicate') return result(200, 'duplicate');
	if (outcome === 'missing') return result(422, 'missing_gift');
	if (outcome === 'applied') return result(200, 'applied');
	return result(200, 'ignored');
}

export function memoryCheckoutStore(
	initial: Record<string, { kind: CheckoutGiftKind; status: CheckoutProgress }> = {}
): CheckoutStore & {
	gifts: Map<string, { kind: CheckoutGiftKind; status: CheckoutProgress }>;
} {
	const events = new Set<string>();
	const gifts = new Map<string, { kind: CheckoutGiftKind; status: CheckoutProgress }>(
		Object.entries(initial).map(([reference, row]) => [
			reference,
			{ kind: row.kind, status: row.status }
		])
	);
	return {
		gifts,
		async consume(input) {
			if (events.has(input.eventId)) return 'duplicate';
			events.add(input.eventId);
			if (!input.nextStatus || !input.onrampReference) return 'ignored';
			const row = gifts.get(input.onrampReference);
			if (!row) {
				events.delete(input.eventId);
				return 'missing';
			}
			if (input.giftKind && row.kind !== input.giftKind) return 'ignored';
			if (row.status !== 'pending') return 'ignored';
			row.status = input.nextStatus;
			return 'applied';
		}
	};
}
