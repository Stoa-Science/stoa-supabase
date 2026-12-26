// Vendored copy of packages/fiat/src/stripeSignature.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/fiat/src/stripeSignature.ts

const TOLERANCE_SECONDS = 300;
const HEX_64 = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

function timingSafeEqual(left: string, right: string): boolean {
	const a = encoder.encode(left);
	const b = encoder.encode(right);
	if (b.length === 0) return a.length === 0;
	let diff = a.length ^ b.length;
	for (let index = 0; index < a.length; index += 1) {
		diff |= (a[index] ?? 0) ^ (b[index % b.length] ?? 0);
	}
	return diff === 0;
}

async function hmacHex(secret: string, payload: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
	return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Build a Stripe-Signature header for a raw payload. Used by tests and local simulations. */
export async function signStripePayload(
	secret: string,
	payload: string,
	timestamp: number
): Promise<string> {
	const mac = await hmacHex(secret, `${timestamp}.${payload}`);
	return `t=${timestamp},v1=${mac}`;
}

/** Verify a Stripe webhook signature against the raw body. Rejects stale timestamps. */
export async function verifyStripeSignature(
	secret: string,
	payload: string,
	header: string,
	nowSeconds: number
): Promise<boolean> {
	if (!secret || !header) return false;
	let timestamp = '';
	const signatures: string[] = [];
	for (const part of header.split(',')) {
		const separator = part.indexOf('=');
		if (separator === -1) continue;
		const key = part.slice(0, separator).trim();
		const value = part
			.slice(separator + 1)
			.trim()
			.toLowerCase();
		if (key === 't') timestamp = value;
		else if (key === 'v1' && HEX_64.test(value)) signatures.push(value);
	}
	if (!/^\d{1,12}$/.test(timestamp) || signatures.length === 0) return false;
	const stamped = Number(timestamp);
	if (!Number.isSafeInteger(stamped) || Math.abs(nowSeconds - stamped) > TOLERANCE_SECONDS) {
		return false;
	}
	const expected = await hmacHex(secret, `${timestamp}.${payload}`);
	return signatures.some((signature) => timingSafeEqual(signature, expected));
}
