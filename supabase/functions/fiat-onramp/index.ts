// supabase/functions/fiat-onramp/index.ts
import { preflightOnramp, startOnramp } from '../_shared/vendor/fiat/onramp.ts';
import {
	cardChargeCents,
	formatPlainDollarsFromCents,
	parseGiftDollars,
	splitUsdcBase
} from '../_shared/vendor/fiat/split.ts';
import { requireUserId, serviceHeaders, supabaseRestConfig } from '../_shared/admin.ts';
import { envValue, isUuid, json, readJson } from '../_shared/http.ts';

Deno.serve(async (request) => {
	if (request.method === 'OPTIONS') return json({ status: 'ok' });
	if (request.method !== 'POST') return json({ status: 'method_not_allowed' }, 405);

	const rest = supabaseRestConfig();
	if (!rest) return json({ status: 'not_set_up' }, 503);

	const payload = await readJson(request);
	if (!payload || !isUuid(payload.project_id)) {
		return json({ status: 'invalid_payload' }, 400);
	}
	if (typeof payload.amount_usd !== 'string') return json({ status: 'invalid_amount' }, 400);
	const giftBase = parseGiftDollars(payload.amount_usd);
	if (giftBase == null) return json({ status: 'invalid_amount' }, 400);

	const onrampEnv = {
		ONRAMP_PROVIDER: envValue('ONRAMP_PROVIDER') ?? '',
		ONRAMP_API_KEY: envValue('ONRAMP_API_KEY') ?? '',
		ONRAMP_API_URL: envValue('ONRAMP_API_URL') ?? '',
		ONRAMP_NETWORK: envValue('ONRAMP_NETWORK') ?? '',
		ONRAMP_SUCCESS_URL: envValue('ONRAMP_SUCCESS_URL') ?? '',
		ONRAMP_CANCEL_URL: envValue('ONRAMP_CANCEL_URL') ?? ''
	};
	const preflight = preflightOnramp(onrampEnv);
	if (preflight === 'not_set_up') return json({ status: 'not_set_up' }, 503);
	if (preflight !== 'ready') return json({ status: preflight }, 400);

	const userId = await requireUserId(request);
	if (!userId) return json({ status: 'sign_in' }, 401);

	const projectResponse = await fetch(
		`${rest.url}/rest/v1/projects?id=eq.${encodeURIComponent(payload.project_id)}&select=id,status,escrow_contract_address`,
		{ headers: serviceHeaders(rest.serviceKey) }
	);
	if (!projectResponse.ok) return json({ status: 'unavailable' }, 502);
	const projects = (await projectResponse.json()) as {
		status?: string;
		escrow_contract_address?: string | null;
	}[];
	const project = projects[0];
	if (!project || (project.status !== 'active' && project.status !== 'open_foundation')) {
		return json({ status: 'not_open' }, 409);
	}
	if (!project.escrow_contract_address) return json({ status: 'not_open' }, 409);

	const coverFee = payload.cover_processing_fee === true;
	const started = await startOnramp(onrampEnv, {
		projectId: payload.project_id,
		amountUsd: payload.amount_usd,
		coverProcessingFee: coverFee,
		destinationAddress: project.escrow_contract_address
	});
	if (started.status !== 'ready') {
		const status = started.status === 'not_set_up' ? 503 : 400;
		return json({ status: started.status }, status);
	}

	const split = splitUsdcBase(giftBase);
	const insert = await fetch(`${rest.url}/rest/v1/donations`, {
		method: 'POST',
		headers: { ...serviceHeaders(rest.serviceKey), prefer: 'return=minimal' },
		body: JSON.stringify({
			project_id: payload.project_id,
			donor_id: userId,
			amount_usd: formatPlainDollarsFromCents(giftBase / 10_000n),
			amount_usdc_base: giftBase.toString(),
			project_share_base: split.project.toString(),
			discipline_share_base: split.discipline.toString(),
			treasury_share_base: split.treasury.toString(),
			fee_covered_by_donor: coverFee,
			show_name: payload.show_name === true,
			charge_usd: formatPlainDollarsFromCents(cardChargeCents(giftBase, coverFee)),
			onramp_reference: started.reference,
			status: 'pending'
		})
	});
	if (!insert.ok) {
		console.error('gift row was not recorded');
		return json({ status: 'unavailable' }, 502);
	}

	return json({ status: 'ready', redirectUrl: started.redirectUrl });
});
