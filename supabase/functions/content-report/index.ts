// supabase/functions/content-report/index.ts
// Staging-switched abuse and concern report intake. Inserts through the
// caller-scoped Supabase client so Postgres RLS, rate limiting, and dedup
// remain the single source of truth.

import { requireUserClient } from '../_shared/admin.ts';
import { asString, isUuid, json, readJson } from '../_shared/http.ts';
import { isReportCategory, readPublishingRuntime } from '../_shared/publishing.ts';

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
	const artifactId =
		payload.artifact_id === undefined || payload.artifact_id === null ? null : payload.artifact_id;
	const category = payload.category;
	const body = asString(payload.body);

	if (
		!isUuid(projectId) ||
		(artifactId !== null && !isUuid(artifactId)) ||
		!isReportCategory(category) ||
		!body ||
		body.length < 20 ||
		body.length > 4000
	) {
		return json({ ok: false, error: 'invalid_payload' }, 400);
	}

	const { data: report, error } = await caller.client
		.from('content_reports')
		.insert({
			project_id: projectId,
			artifact_id: artifactId,
			category,
			body
		})
		.select('id, project_id, artifact_id, reporter_id, category, body, status, created_at')
		.single();

	if (error) {
		if (error.code === '23505') {
			return json({ ok: false, error: 'duplicate_report' }, 409);
		}
		if (error.message.includes('too many reports')) {
			return json({ ok: false, error: 'rate_limited' }, 429);
		}
		if (error.message.includes('artifact does not belong')) {
			return json({ ok: false, error: 'invalid_artifact' }, 400);
		}
		if (error.code === '42501') {
			return json({ ok: false, error: 'project_not_reportable' }, 404);
		}
		console.error('content-report insert failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}

	return json({ ok: true, report }, 201);
});
