// supabase/functions/_shared/http.ts
import { readRawBodyBounded } from './read_body.ts';

export { readRawBodyBounded };

// Any browser origin may call these functions, which covers local dev and the
// staging site. Replace this with an explicit allow list before narrowing it.
export const corsHeaders: Record<string, string> = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Headers':
		'authorization, x-client-info, apikey, content-type, x-stoa-dispatch-secret, x-stoa-signature, stripe-signature, x-stoa-relayer',
	'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
	'Content-Type': 'application/json'
};

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
	return typeof value === 'string' && UUID_REGEX.test(value);
}

export function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

export function envValue(name: string): string | null {
	const value = Deno.env.get(name);
	if (!value) return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export async function readJson(
	req: Request,
	maxBytes = 100_000
): Promise<Record<string, unknown> | null> {
	const raw = await readRawBodyBounded(req, maxBytes);
	if (!raw) return null;
	try {
		const body = JSON.parse(raw) as unknown;
		if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
		return body as Record<string, unknown>;
	} catch {
		return null;
	}
}

export function asString(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}
