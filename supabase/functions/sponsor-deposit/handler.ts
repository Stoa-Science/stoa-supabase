// supabase/functions/sponsor-deposit/handler.ts
import {
	sponsorUserOperation,
	type PaymasterEnv,
	type SponsorMode
} from '../_shared/vendor/fiat/paymaster.ts';
import { timingSafeEqual } from '../_shared/vendor/porch-bridge/sign.ts';
import { json, readJson } from '../_shared/http.ts';

export interface SponsorDepositDeps {
	relayerSecret: string | null;
	paymasterEnv: PaymasterEnv;
	fetchImpl?: typeof fetch;
}

function parseSponsorRequest(
	body: Record<string, unknown>
): { userOp: Record<string, unknown>; mode: SponsorMode } | null {
	if ('userOp' in body) {
		const nested = body.userOp;
		if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return null;
		const rawMode = body.mode;
		if (rawMode !== undefined && rawMode !== 'final' && rawMode !== 'stub') return null;
		return {
			userOp: nested as Record<string, unknown>,
			mode: rawMode === 'stub' ? 'stub' : 'final'
		};
	}
	return { userOp: body, mode: 'final' };
}

export async function handleSponsorDeposit(
	request: Request,
	deps: SponsorDepositDeps
): Promise<Response> {
	if (request.method === 'OPTIONS') return json({ status: 'ok' });
	if (request.method !== 'POST') return json({ status: 'method_not_allowed' }, 405);

	const relayerSecret = deps.relayerSecret?.trim() ?? '';
	if (!relayerSecret) return json({ status: 'not_set_up' }, 503);

	const presented = request.headers.get('x-stoa-relayer') ?? '';
	if (presented.length === 0 || !timingSafeEqual(presented, relayerSecret)) {
		return json({ status: 'not_allowed' }, 401);
	}

	const rawBody = await readJson(request, 65_536);
	if (!rawBody) return json({ status: 'invalid_payload' }, 400);

	const parsed = parseSponsorRequest(rawBody);
	if (!parsed) return json({ status: 'invalid_payload' }, 400);

	const sponsored = await sponsorUserOperation(
		deps.paymasterEnv,
		parsed.userOp,
		deps.fetchImpl ?? fetch,
		{ mode: parsed.mode }
	);
	if (sponsored.status === 'not_set_up') return json({ status: 'not_set_up' }, 503);
	if (sponsored.status === 'refused') return json({ status: 'refused' }, 400);
	if (sponsored.status === 'invalid_payload') return json({ status: 'invalid_payload' }, 400);
	if (sponsored.status !== 'ready') return json({ status: 'unavailable' }, 502);

	return json(sponsored);
}
