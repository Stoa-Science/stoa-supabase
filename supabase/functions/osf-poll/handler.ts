// supabase/functions/osf-poll/handler.ts
import {
	OSF_HEARTBEAT_SUMMARY,
	heartbeatRecordMessage,
	hmacHex,
	osfLogDeliveryId,
	parseOsfLogPage,
	parseOsfNodeInput,
	pickLatestOsfActivityLog,
	randomNonce,
	sameOriginUrl,
	timingSafeEqual
} from '../_shared/vendor/porch-bridge/index.ts';
import { json } from '../_shared/http.ts';

export interface OsfPollProjectRow {
	id: string;
	osf_node_id: string;
	status: string;
	last_verified_at: string | null;
}

export interface RecordOsfHeartbeatInput {
	nodeId: string;
	summary: string;
	signature: string;
	nonce: string;
	deliveryId: string;
}

export interface RecordOsfHeartbeatResult {
	ok?: boolean;
	duplicate?: boolean;
	project_id?: string;
}

export interface OsfPollStore {
	listLinkedProjects: (
		limit: number
	) => Promise<{ ok: true; projects: OsfPollProjectRow[] } | { ok: false }>;
	recordOsfHeartbeat: (
		input: RecordOsfHeartbeatInput
	) => Promise<{ ok: true; data: RecordOsfHeartbeatResult | null } | { ok: false }>;
}

export interface OsfPollDeps {
	dispatchSecret: string | null;
	signingSecret: string | null;
	apiBase: string;
	store: OsfPollStore;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	sweepBudgetMs?: number;
	paceMs?: number;
	batchLimit?: number;
	nowMs?: () => number;
	sleepImpl?: (ms: number) => Promise<void>;
}

const DEFAULT_BATCH_LIMIT = 25;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SWEEP_BUDGET_MS = 40_000;
const DEFAULT_PACE_MS = 250;

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function handleOsfPoll(req: Request, deps: OsfPollDeps): Promise<Response> {
	if (req.method === 'OPTIONS') return json({ ok: true });
	if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);

	const providedSecret = req.headers.get('x-stoa-dispatch-secret');
	if (!providedSecret || !deps.dispatchSecret || !timingSafeEqual(providedSecret, deps.dispatchSecret)) {
		return json({ ok: false, error: 'forbidden' }, 401);
	}
	if (!deps.signingSecret) {
		return json({ ok: false, error: 'not_configured' }, 503);
	}

	const listed = await deps.store.listLinkedProjects(deps.batchLimit ?? DEFAULT_BATCH_LIMIT);
	if (!listed.ok) return json({ ok: false, error: 'unavailable' }, 500);

	const fetchImpl = deps.fetchImpl ?? fetch;
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const sweepBudgetMs = deps.sweepBudgetMs ?? DEFAULT_SWEEP_BUDGET_MS;
	const paceMs = deps.paceMs ?? DEFAULT_PACE_MS;
	const nowMs = deps.nowMs ?? Date.now;
	const sleepImpl = deps.sleepImpl ?? defaultSleep;
	const deadlineMs = nowMs() + sweepBudgetMs;

	let checked = 0;
	let recorded = 0;
	let duplicates = 0;
	let unchanged = 0;
	let skipped = 0;
	let errors = 0;
	let rateLimited = false;

	for (const project of listed.projects) {
		if (project.status !== 'active' && project.status !== 'paused') {
			skipped += 1;
			continue;
		}
		const trimmedNode = project.osf_node_id.trim();
		const nodeId = parseOsfNodeInput(trimmedNode);
		if (!nodeId || nodeId !== trimmedNode) {
			skipped += 1;
			continue;
		}
		const remainingMs = deadlineMs - nowMs();
		if (remainingMs <= 0) break;

		if (checked > 0 && paceMs > 0) {
			await sleepImpl(paceMs);
			if (deadlineMs - nowMs() <= 0) break;
		}

		checked += 1;
		const url = sameOriginUrl(
			`${deps.apiBase.replace(/\/$/, '')}/nodes/${encodeURIComponent(nodeId)}/logs/?page[size]=10`,
			deps.apiBase
		);
		if (!url) {
			skipped += 1;
			continue;
		}

		try {
			const response = await fetchImpl(url, {
				redirect: 'error',
				signal: AbortSignal.timeout(Math.min(timeoutMs, Math.max(1, deadlineMs - nowMs()))),
				headers: { Accept: 'application/vnd.api+json' }
			});

			if (response.status === 429) {
				await response.body?.cancel().catch(() => undefined);
				rateLimited = true;
				errors += 1;
				break;
			}
			if (
				response.status === 401 ||
				response.status === 403 ||
				response.status === 404 ||
				response.status === 410
			) {
				await response.body?.cancel().catch(() => undefined);
				skipped += 1;
				continue;
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => undefined);
				errors += 1;
				continue;
			}

			const body = await response.json();
			const parsed = parseOsfLogPage(body);
			const latest = pickLatestOsfActivityLog(parsed.items, project.last_verified_at);
			if (!latest) {
				unchanged += 1;
				continue;
			}

			const nonce = randomNonce();
			const summary = OSF_HEARTBEAT_SUMMARY;
			const signature = await hmacHex(
				deps.signingSecret,
				heartbeatRecordMessage({
					projectId: project.id,
					source: 'osf',
					summary,
					nonce
				})
			);
			const deliveryId = await osfLogDeliveryId(latest.id);
			const saved = await deps.store.recordOsfHeartbeat({
				nodeId,
				summary,
				signature,
				nonce,
				deliveryId
			});
			if (!saved.ok || saved.data?.ok !== true) {
				errors += 1;
				continue;
			}
			if (saved.data.duplicate === true) duplicates += 1;
			else recorded += 1;
		} catch (caught) {
			console.error(
				`osf-poll project ${project.id}: ${caught instanceof Error ? caught.message : 'failed'}`
			);
			errors += 1;
		}
	}

	return json({
		ok: true,
		checked,
		recorded,
		duplicates,
		unchanged,
		skipped,
		errors,
		rate_limited: rateLimited
	});
}
