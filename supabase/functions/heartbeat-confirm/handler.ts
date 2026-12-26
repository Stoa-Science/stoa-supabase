// supabase/functions/heartbeat-confirm/handler.ts
import { readHeartbeatToken, sha256Hex } from '../_shared/vendor/porch-bridge/index.ts';
import { asString, json, readJson } from '../_shared/http.ts';

export interface ConsumeHeartbeatInput {
	tokenHash: string;
	nonce: string;
	projectId: string;
	choice: 'active' | 'paused';
}

export interface HeartbeatConfirmDeps {
	signingSecret: string | null;
	consumeToken: (
		input: ConsumeHeartbeatInput
	) => Promise<{ ok: true; data: unknown } | { ok: false }>;
	nowMs?: () => number;
}

export async function handleHeartbeatConfirm(
	req: Request,
	deps: HeartbeatConfirmDeps
): Promise<Response> {
	if (req.method === 'OPTIONS') return json({ ok: true });
	if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);

	if (!deps.signingSecret) return json({ ok: false, error: 'email_not_configured' }, 503);

	const body = await readJson(req, 16_384);
	if (!body) return json({ ok: false, error: 'incomplete' }, 400);
	const token = asString(body.token);
	const choice = body.choice === 'active' || body.choice === 'paused' ? body.choice : null;
	if (!token || token.length > 2048 || !choice) {
		return json({ ok: false, error: 'incomplete' }, 400);
	}

	const claims = await readHeartbeatToken(deps.signingSecret, token);
	const now = (deps.nowMs ?? Date.now)();
	if (!claims || claims.expiresAt * 1000 <= now) {
		return json({ ok: false, error: 'used_or_expired' });
	}

	const consumed = await deps.consumeToken({
		tokenHash: await sha256Hex(token),
		nonce: claims.nonce,
		projectId: claims.projectId,
		choice
	});
	if (!consumed.ok) return json({ ok: false, error: 'unavailable' }, 500);
	return json(consumed.data ?? { ok: false, error: 'used_or_expired' });
}
