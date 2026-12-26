// supabase/functions/field-pool-onramp/handler.ts
import {
	preflightOnramp,
	startFieldPoolOnramp,
	type OnrampEnv
} from '../_shared/vendor/fiat/onramp.ts';
import {
	cardChargeCents,
	formatPlainDollarsFromCents,
	parseGiftDollars,
	splitFieldPoolUsdcBase
} from '../_shared/vendor/fiat/split.ts';
import { serviceHeaders } from '../_shared/admin.ts';
import { isUuid, json, readJson } from '../_shared/http.ts';

export interface FieldPoolOnrampDeps {
	rest: { url: string; serviceKey: string } | null;
	onrampEnv: OnrampEnv;
	escrowAddress: string;
	requireUserId: (request: Request) => Promise<string | null>;
	fetchImpl?: typeof fetch;
}

interface TaxonomyNodeRow {
	id?: string;
	level?: string;
	parent_id?: string | null;
}

async function fetchTaxonomyNode(
	rest: { url: string; serviceKey: string },
	nodeId: string,
	fetchImpl: typeof fetch
): Promise<TaxonomyNodeRow | null | 'error'> {
	const response = await fetchImpl(
		`${rest.url}/rest/v1/taxonomy_nodes?id=eq.${encodeURIComponent(nodeId)}&select=id,level,parent_id`,
		{ headers: serviceHeaders(rest.serviceKey) }
	);
	if (!response.ok) return 'error';
	const rows = (await response.json()) as TaxonomyNodeRow[];
	return rows[0] ?? null;
}

export async function handleFieldPoolOnramp(
	request: Request,
	deps: FieldPoolOnrampDeps
): Promise<Response> {
	if (request.method === 'OPTIONS') return json({ status: 'ok' });
	if (request.method !== 'POST') return json({ status: 'method_not_allowed' }, 405);

	if (!deps.rest) return json({ status: 'not_set_up' }, 503);
	const fetchImpl = deps.fetchImpl ?? fetch;

	const payload = await readJson(request);
	if (!payload || !isUuid(payload.field_id)) {
		return json({ status: 'invalid_payload' }, 400);
	}
	const fieldId = payload.field_id.toLowerCase();
	const rawSubfield = payload.subfield_id;
	if (rawSubfield !== undefined && rawSubfield !== null && rawSubfield !== '' && !isUuid(rawSubfield)) {
		return json({ status: 'invalid_payload' }, 400);
	}
	const subfieldId =
		typeof rawSubfield === 'string' && rawSubfield.length > 0 ? rawSubfield.toLowerCase() : null;

	if (typeof payload.amount_usd !== 'string') return json({ status: 'invalid_amount' }, 400);
	const giftBase = parseGiftDollars(payload.amount_usd);
	if (giftBase == null) return json({ status: 'invalid_amount' }, 400);

	const userId = await deps.requireUserId(request);
	if (!userId) return json({ status: 'sign_in' }, 401);

	const preflight = preflightOnramp(deps.onrampEnv);
	if (preflight === 'not_set_up') return json({ status: 'not_set_up' }, 503);
	if (preflight !== 'ready') return json({ status: preflight }, 400);

	if ((deps.onrampEnv.ONRAMP_PROVIDER ?? '').trim() === 'coinbase' && deps.escrowAddress.trim() === '') {
		return json({ status: 'not_set_up' }, 503);
	}

	const fieldNode = await fetchTaxonomyNode(deps.rest, fieldId, fetchImpl);
	if (fieldNode === 'error') return json({ status: 'unavailable' }, 502);
	if (!fieldNode || fieldNode.level !== 'field') {
		return json({ status: 'invalid_field' }, 400);
	}

	if (subfieldId) {
		const childNode = await fetchTaxonomyNode(deps.rest, subfieldId, fetchImpl);
		if (childNode === 'error') return json({ status: 'unavailable' }, 502);
		if (!childNode) return json({ status: 'invalid_field' }, 400);
		if (childNode.level === 'subfield') {
			if ((childNode.parent_id ?? '').toLowerCase() !== fieldId) {
				return json({ status: 'invalid_field' }, 400);
			}
		} else if (childNode.level === 'topic') {
			if (!childNode.parent_id || !isUuid(childNode.parent_id)) {
				return json({ status: 'invalid_field' }, 400);
			}
			const parentNode = await fetchTaxonomyNode(deps.rest, childNode.parent_id, fetchImpl);
			if (parentNode === 'error') return json({ status: 'unavailable' }, 502);
			if (
				!parentNode ||
				parentNode.level !== 'subfield' ||
				(parentNode.parent_id ?? '').toLowerCase() !== fieldId
			) {
				return json({ status: 'invalid_field' }, 400);
			}
		} else {
			return json({ status: 'invalid_field' }, 400);
		}
	}

	const coverFee = payload.cover_processing_fee === true;
	const started = await startFieldPoolOnramp(
		deps.onrampEnv,
		{
			fieldId,
			subfieldId,
			amountUsd: payload.amount_usd,
			coverProcessingFee: coverFee,
			destinationAddress: deps.escrowAddress.trim() || undefined
		},
		fetchImpl
	);
	if (started.status !== 'ready') {
		const status = started.status === 'not_set_up' ? 503 : 400;
		return json({ status: started.status }, status);
	}

	const split = splitFieldPoolUsdcBase(giftBase);
	const insert = await fetchImpl(`${deps.rest.url}/rest/v1/field_pool_gifts`, {
		method: 'POST',
		headers: { ...serviceHeaders(deps.rest.serviceKey), prefer: 'return=minimal' },
		body: JSON.stringify({
			field_id: fieldId,
			subfield_id: subfieldId,
			donor_id: userId,
			amount_usd: formatPlainDollarsFromCents(giftBase / 10_000n),
			amount_usdc_base: giftBase.toString(),
			pool_share_base: split.pool.toString(),
			treasury_share_base: split.treasury.toString(),
			fee_covered_by_donor: coverFee,
			show_name: payload.show_name === true,
			charge_usd: formatPlainDollarsFromCents(cardChargeCents(giftBase, coverFee)),
			onramp_reference: started.reference,
			status: 'pending'
		})
	});
	if (!insert.ok) {
		console.error('field pool gift row was not recorded');
		return json({ status: 'unavailable' }, 502);
	}

	return json({ status: 'ready', redirectUrl: started.redirectUrl });
}
