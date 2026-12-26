// supabase/functions/heartbeat-dispatch/handler.ts
import {
	heartbeatEmail,
	heartbeatRecordMessage,
	hmacHex,
	issueHeartbeatToken,
	randomNonce,
	sha256Hex,
	timingSafeEqual
} from '../_shared/vendor/porch-bridge/index.ts';
import { asString, isUuid, json, readJson } from '../_shared/http.ts';
import { sendMail, type MailTransportConfig, type SendMailInput } from '../_shared/mail.ts';

export interface ProjectRow {
	id: string;
	title: string;
	owner_id: string;
	status: string;
}

export interface PendingHeartbeatRecord {
	project_id: string;
	source: 'email';
	state: 'pending';
	summary: string;
	token_hash: string;
	signature: string;
	nonce: string;
	expires_at: string;
}

export interface HeartbeatDispatchStore {
	getProject: (projectId: string) => Promise<{ ok: true; project: ProjectRow | null } | { ok: false }>;
	listDueProjects: (
		cutoffIso: string,
		limit: number
	) => Promise<{ ok: true; projects: ProjectRow[] } | { ok: false }>;
	listProjectIdsWithPendingEmail: (
		projectIds: string[],
		nowIso: string
	) => Promise<{ ok: true; projectIds: Set<string> } | { ok: false }>;
	getOwnerEmail: (ownerId: string) => Promise<string | null>;
	insertPendingHeartbeat: (row: PendingHeartbeatRecord) => Promise<{ id: string } | null>;
	supersedeOtherPendingHeartbeats: (
		projectId: string,
		keepId: string,
		nowIso: string
	) => Promise<void>;
	deleteHeartbeat: (id: string) => Promise<void>;
}

export interface HeartbeatDispatchDeps {
	dispatchSecret: string | null;
	signingSecret: string | null;
	mailTransport: MailTransportConfig | null;
	porchUrl: string;
	intervalDays: number;
	tokenTtlHours: number;
	requireUserId: (req: Request) => Promise<string | null>;
	store: HeartbeatDispatchStore;
	sendMailImpl?: (config: MailTransportConfig, input: SendMailInput) => Promise<void>;
	nowMs?: () => number;
	sleepImpl?: (ms: number) => Promise<void>;
	resendDelayMs?: number;
}

const SWEEP_BATCH_LIMIT = 25;
const DEFAULT_RESEND_DELAY_MS = 600;

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function handleHeartbeatDispatch(
	req: Request,
	deps: HeartbeatDispatchDeps
): Promise<Response> {
	if (req.method === 'OPTIONS') return json({ ok: true });
	if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);

	const providedSecret = req.headers.get('x-stoa-dispatch-secret');
	if (providedSecret != null) {
		if (!deps.dispatchSecret || !timingSafeEqual(providedSecret, deps.dispatchSecret)) {
			return json({ ok: false, error: 'forbidden' }, 401);
		}
		const swept = await sweep(deps);
		if (!swept.ok) return json({ ok: false, error: swept.error }, 500);
		return json(swept);
	}

	const userId = await deps.requireUserId(req);
	if (!userId) return json({ ok: false, error: 'sign_in' }, 401);
	const body = await readJson(req, 16_384);
	const projectId = body ? asString(body.project_id) : null;
	if (!projectId || !isUuid(projectId)) return json({ ok: false, error: 'incomplete' }, 400);

	const lookup = await deps.store.getProject(projectId);
	if (!lookup.ok) return json({ ok: false, error: 'unavailable' }, 500);
	if (!lookup.project || lookup.project.owner_id !== userId) {
		return json({ ok: false, error: 'forbidden' }, 403);
	}
	return json(await sendForProject(lookup.project, deps));
}

async function sweep(
	deps: HeartbeatDispatchDeps
): Promise<{ ok: true; sent: number; skipped: number } | { ok: false; error: string }> {
	const now = (deps.nowMs ?? Date.now)();
	const nowIso = new Date(now).toISOString();
	const cutoffIso = new Date(now - deps.intervalDays * 86_400_000).toISOString();
	const due = await deps.store.listDueProjects(cutoffIso, SWEEP_BATCH_LIMIT);
	if (!due.ok) return { ok: false, error: 'unavailable' };
	if (due.projects.length === 0) return { ok: true, sent: 0, skipped: 0 };

	const pendingLookup = await deps.store.listProjectIdsWithPendingEmail(
		due.projects.map((project) => project.id),
		nowIso
	);
	if (!pendingLookup.ok) return { ok: false, error: 'unavailable' };

	let sent = 0;
	let skipped = 0;
	const sleepImpl = deps.sleepImpl ?? defaultSleep;
	const delayMs = deps.resendDelayMs ?? DEFAULT_RESEND_DELAY_MS;

	for (const project of due.projects) {
		if (pendingLookup.projectIds.has(project.id)) {
			skipped += 1;
			continue;
		}
		if (deps.mailTransport?.provider === 'resend' && sent > 0 && delayMs > 0) {
			await sleepImpl(delayMs);
		}
		const result = await sendForProject(project, deps);
		if (result.ok) sent += 1;
		else skipped += 1;
	}
	return { ok: true, sent, skipped };
}

async function sendForProject(
	project: ProjectRow,
	deps: HeartbeatDispatchDeps
): Promise<{ ok: true } | { ok: false; error: string }> {
	if (project.status !== 'active' && project.status !== 'paused') {
		return { ok: false, error: 'not_listed' };
	}
	if (!deps.signingSecret || !deps.mailTransport) {
		return { ok: false, error: 'email_not_configured' };
	}

	const email = await deps.store.getOwnerEmail(project.owner_id);
	if (!email) return { ok: false, error: 'missing_email' };

	const now = (deps.nowMs ?? Date.now)();
	const nonce = randomNonce();
	const expiresAt = Math.floor(now / 1000) + deps.tokenTtlHours * 3600;
	const summary = `Activity check for ${project.title.replace(/[\r\n]/g, ' ')}`.slice(0, 500);
	const signature = await hmacHex(
		deps.signingSecret,
		heartbeatRecordMessage({ projectId: project.id, source: 'email', summary, nonce })
	);
	const token = await issueHeartbeatToken(deps.signingSecret, {
		projectId: project.id,
		nonce,
		expiresAt
	});
	const tokenHash = await sha256Hex(token);

	const inserted = await deps.store.insertPendingHeartbeat({
		project_id: project.id,
		source: 'email',
		state: 'pending',
		summary,
		token_hash: tokenHash,
		signature,
		nonce,
		expires_at: new Date(expiresAt * 1000).toISOString()
	});
	if (!inserted) return { ok: false, error: 'unavailable' };

	const porch = deps.porchUrl.replace(/\/$/, '');
	const encoded = encodeURIComponent(token);
	const mail = heartbeatEmail({
		projectTitle: project.title,
		activeUrl: `${porch}/heartbeat/confirm?token=${encoded}&choice=active`,
		pausedUrl: `${porch}/heartbeat/confirm?token=${encoded}&choice=paused`
	});

	const sendMailImpl = deps.sendMailImpl ?? ((config, input) => sendMail(config, input));
	try {
		await sendMailImpl(deps.mailTransport, {
			to: email,
			subject: mail.subject,
			text: mail.text,
			idempotencyKey: `heartbeat/${inserted.id}`
		});
	} catch (caught) {
		console.error(caught instanceof Error ? caught.message : 'heartbeat email failed');
		await deps.store.deleteHeartbeat(inserted.id);
		return { ok: false, error: 'email_failed' };
	}

	await deps.store.supersedeOtherPendingHeartbeats(
		project.id,
		inserted.id,
		new Date(now).toISOString()
	);
	return { ok: true };
}
