// supabase/functions/moderate-content/handler.ts
import type { ModerationActionKind } from '../_shared/vendor/types/index.ts';
import { asString, isUuid, json, readJson } from '../_shared/http.ts';
import { isModerationActionKind, type PublishingRuntime } from '../_shared/publishing.ts';

export interface ModerationRpcParams {
	target_project_id: string;
	action_kind: ModerationActionKind;
	action_reason: string;
	target_artifact_id: string | null;
	target_report_id: string | null;
	action_public_notice: string | null;
}

export interface ModerationRpcError {
	code?: string;
	message: string;
}

export interface ModerateContentDeps {
	runtime: PublishingRuntime;
	requireUser: (request: Request) => Promise<{
		applyModerationAction: (
			params: ModerationRpcParams
		) => Promise<{ data: unknown; error: ModerationRpcError | null }>;
	} | null>;
}

export async function handleModerateContent(
	request: Request,
	deps: ModerateContentDeps
): Promise<Response> {
	if (request.method === 'OPTIONS') return json({ ok: true });
	if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

	if (!deps.runtime.status.moderation_enabled) {
		return json({ ok: false, error: 'moderation_disabled' }, 503);
	}

	const caller = await deps.requireUser(request);
	if (!caller) return json({ ok: false, error: 'sign_in' }, 401);

	const payload = await readJson(request, 16_384);
	if (!payload) return json({ ok: false, error: 'invalid_payload' }, 400);

	const projectId = payload.project_id;
	const kind = payload.kind;
	const reason = asString(payload.reason);
	const artifactId =
		payload.artifact_id === undefined || payload.artifact_id === null ? null : payload.artifact_id;
	const reportId =
		payload.report_id === undefined || payload.report_id === null ? null : payload.report_id;
	const rawNotice =
		payload.public_notice === undefined || payload.public_notice === null
			? null
			: asString(payload.public_notice);

	if (
		!isUuid(projectId) ||
		!isModerationActionKind(kind) ||
		!reason ||
		reason.length < 10 ||
		reason.length > 4000 ||
		(artifactId !== null && !isUuid(artifactId)) ||
		(reportId !== null && !isUuid(reportId)) ||
		(rawNotice !== null && rawNotice.length > 500)
	) {
		return json({ ok: false, error: 'invalid_payload' }, 400);
	}

	const { data: actionId, error } = await caller.applyModerationAction({
		target_project_id: projectId,
		action_kind: kind,
		action_reason: reason,
		target_artifact_id: artifactId,
		target_report_id: reportId,
		action_public_notice: rawNotice
	});

	if (error) {
		if (error.code === '42501') {
			return json({ ok: false, error: 'forbidden' }, 403);
		}
		if (error.code === 'P0001') {
			return json({ ok: false, error: 'moderation_rejected', detail: error.message }, 400);
		}
		console.error('moderate-content rpc failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}

	return json({ ok: true, action_id: actionId });
}
