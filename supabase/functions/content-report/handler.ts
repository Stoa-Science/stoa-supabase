// supabase/functions/content-report/handler.ts
import type { ReportCategory } from '../_shared/vendor/types/index.ts';
import { asString, isUuid, json, readJson } from '../_shared/http.ts';
import { isReportCategory, type PublishingRuntime } from '../_shared/publishing.ts';

export interface ContentReportInsert {
	project_id: string;
	artifact_id: string | null;
	category: ReportCategory;
	body: string;
}

export interface ContentReportRow {
	id: string;
	project_id: string;
	artifact_id: string | null;
	reporter_id: string;
	category: ReportCategory;
	body: string;
	status: string;
	created_at: string;
}

export interface ContentReportError {
	code?: string;
	message: string;
}

export interface ContentReportDeps {
	runtime: PublishingRuntime;
	requireUser: (request: Request) => Promise<{
		insertReport: (
			row: ContentReportInsert
		) => Promise<{ data: ContentReportRow | null; error: ContentReportError | null }>;
	} | null>;
}

export async function handleContentReport(
	request: Request,
	deps: ContentReportDeps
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

	const { data: report, error } = await caller.insertReport({
		project_id: projectId,
		artifact_id: artifactId,
		category,
		body
	});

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
}
