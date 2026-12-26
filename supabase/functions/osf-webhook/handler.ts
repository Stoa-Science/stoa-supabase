// supabase/functions/osf-webhook/handler.ts
import {
	heartbeatRecordMessage,
	hmacHex,
	planOsfWebhook,
	randomNonce,
	sha256Hex,
	verifyWebhookBody
} from '../_shared/vendor/porch-bridge/index.ts';
import { json, readRawBodyBounded } from '../_shared/http.ts';

export interface RecordOsfHeartbeatInput {
	nodeId: string;
	summary: string;
	signature: string;
	nonce: string;
	deliveryId: string;
}

export interface OsfWebhookDeps {
	webhookSecret: string | null;
	signingSecret: string | null;
	findProjectByOsfNode: (
		nodeId: string
	) => Promise<{ ok: true; projectId: string | null } | { ok: false }>;
	recordOsfHeartbeat: (
		input: RecordOsfHeartbeatInput
	) => Promise<{ ok: true; data: unknown } | { ok: false }>;
}

export async function handleOsfWebhook(req: Request, deps: OsfWebhookDeps): Promise<Response> {
	if (req.method === 'OPTIONS') return json({ ok: true });
	if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);

	if (!deps.webhookSecret || !deps.signingSecret) {
		return json({ ok: false, error: 'osf_not_configured' }, 503);
	}

	const raw = await readRawBodyBounded(req, 100_000);
	if (raw == null || raw.length === 0) {
		return json({ ok: false, error: 'bad_json' }, 400);
	}
	const signature = req.headers.get('x-stoa-signature');
	if (!(await verifyWebhookBody(deps.webhookSecret, raw, signature))) {
		return json({ ok: false, error: 'bad_signature' }, 401);
	}

	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		return json({ ok: false, error: 'bad_json' }, 400);
	}

	const plan = planOsfWebhook(body);
	if (plan.action === 'ignore') {
		return json({ ok: true, ignored: true, reason: plan.reason });
	}

	const projectLookup = await deps.findProjectByOsfNode(plan.nodeId);
	if (!projectLookup.ok) return json({ ok: false, error: 'unavailable' }, 500);
	if (!projectLookup.projectId) {
		return json({ ok: true, ignored: true, reason: 'unknown_node' });
	}

	const nonce = randomNonce();
	const recordSignature = await hmacHex(
		deps.signingSecret,
		heartbeatRecordMessage({
			projectId: projectLookup.projectId,
			source: 'osf',
			summary: plan.summary,
			nonce
		})
	);
	const deliveryId = plan.deliveryId ?? (await sha256Hex(raw)).slice(0, 32);
	const recorded = await deps.recordOsfHeartbeat({
		nodeId: plan.nodeId,
		summary: plan.summary,
		signature: recordSignature,
		nonce,
		deliveryId
	});
	if (!recorded.ok) return json({ ok: false, error: 'unavailable' }, 500);
	return json(recorded.data ?? { ok: false });
}
