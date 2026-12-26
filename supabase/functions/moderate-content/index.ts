// supabase/functions/moderate-content/index.ts
// Staging-switched moderator/admin action endpoint. Delegates atomically to
// public.apply_moderation_action under the caller's session so Postgres enforces
// staff role checks and writes the append-only moderation_actions audit row.

import { requireUserClient } from '../_shared/admin.ts';
import { asString, isUuid, json, readJson } from '../_shared/http.ts';
import { isModerationActionKind, readPublishingRuntime } from '../_shared/publishing.ts';

Deno.serve(async (request) => {
	if (request.method === 'OPTIONS') return json({ ok: true });
	if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

	const runtime = readPublishingRuntime();
	if (!runtime.status.moderation_enabled) {
		return json({ ok: false, error: 'moderation_disabled' }, 503);
	}

	const caller = await requireUserClient(request);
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

	const { data: actionId, error } = await caller.client.rpc('apply_moderation_action', {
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
});
