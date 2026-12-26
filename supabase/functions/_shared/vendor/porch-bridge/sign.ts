// Vendored copy of packages/porch-bridge/src/sign.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/porch-bridge/src/sign.ts

const encoder = new TextEncoder();

export interface HeartbeatTokenClaims {
	projectId: string;
	nonce: string;
	expiresAt: number;
}

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_32 = /^[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function randomNonce(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return toHex(bytes.buffer);
}

/**
 * Constant-time UTF-8 string comparison.
 * Pass the untrusted value as `left` and the expected secret/digest as `right`
 * so loop iterations depend only on caller-supplied input length, never secret length.
 */
export function timingSafeEqual(left: string, right: string): boolean {
	const a = encoder.encode(left);
	const b = encoder.encode(right);
	if (b.length === 0) return a.length === 0;
	let diff = a.length ^ b.length;
	for (let index = 0; index < a.length; index += 1) {
		diff |= a[index] ^ b[index % b.length];
	}
	return diff === 0;
}

function toHex(buffer: ArrayBuffer): string {
	return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function hmacHex(secret: string, message: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		'raw',
		encoder.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
	return toHex(signature);
}

export async function sha256Hex(message: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', encoder.encode(message));
	return toHex(digest);
}

export function heartbeatRecordMessage(input: {
	projectId: string;
	source: 'email' | 'osf';
	summary: string;
	nonce: string;
}): string {
	return ['stoa-heartbeat-v1', input.source, input.projectId, input.nonce, input.summary].join('\n');
}

function bytesToBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function base64UrlToBytes(value: string): Uint8Array {
	const padded = value.replaceAll('-', '+').replaceAll('_', '/');
	const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
	const binary = atob(padded + pad);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

/** Signed single-use token. The porch stores only a hash of this string. */
export async function issueHeartbeatToken(
	secret: string,
	claims: HeartbeatTokenClaims
): Promise<string> {
	const payload = bytesToBase64Url(
		encoder.encode(
			JSON.stringify({
				v: 1,
				projectId: claims.projectId,
				nonce: claims.nonce,
				expiresAt: claims.expiresAt
			})
		)
	);
	const signature = await hmacHex(secret, payload);
	return `${payload}.${signature}`;
}

export async function readHeartbeatToken(
	secret: string,
	token: string
): Promise<HeartbeatTokenClaims | null> {
	if (!secret || token.length === 0 || token.length > 2048) return null;
	const dot = token.lastIndexOf('.');
	if (dot <= 0) return null;
	const payload = token.slice(0, dot);
	const signature = token.slice(dot + 1);
	if (!HEX_64.test(signature)) return null;
	const expected = await hmacHex(secret, payload);
	if (!timingSafeEqual(signature, expected)) return null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload)));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object') return null;
	const row = parsed as {
		v?: unknown;
		projectId?: unknown;
		nonce?: unknown;
		expiresAt?: unknown;
	};
	if (row.v !== 1) return null;
	if (typeof row.projectId !== 'string' || !UUID.test(row.projectId)) return null;
	if (typeof row.nonce !== 'string' || !HEX_32.test(row.nonce)) return null;
	if (typeof row.expiresAt !== 'number' || !Number.isFinite(row.expiresAt)) return null;
	return { projectId: row.projectId, nonce: row.nonce, expiresAt: row.expiresAt };
}

export async function signWebhookBody(secret: string, rawBody: string): Promise<string> {
	return hmacHex(secret, rawBody);
}

export async function verifyWebhookBody(
	secret: string,
	rawBody: string,
	header: string | null
): Promise<boolean> {
	if (!secret || !header) return false;
	const clean = header.trim().toLowerCase();
	if (!HEX_64.test(clean)) return false;
	const expected = await hmacHex(secret, rawBody);
	return timingSafeEqual(clean, expected);
}
