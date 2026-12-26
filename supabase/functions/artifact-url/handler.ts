// supabase/functions/artifact-url/handler.ts
import { isUuid, json, readJson } from '../_shared/http.ts';
import { basenameFromPath, type PublishingRuntime } from '../_shared/publishing.ts';
import { presignGetObject } from '../_shared/s3.ts';

export interface ArtifactLookupRow {
	id: string;
	project_id: string;
	path: string;
	oid: string;
	size_bytes: number | string;
	takedown_state: string;
	takedown_notice: string | null;
}

export interface ProjectLookupRow {
	id: string;
	owner_id: string;
	status: string;
}

export interface ArtifactUrlAdmin {
	findProject: (
		projectId: string
	) => Promise<{ data: ProjectLookupRow | null; error: unknown }>;
	findUserRole: (
		userId: string
	) => Promise<{ data: { role?: string | null } | null; error: unknown }>;
	findBlob: (
		oid: string
	) => Promise<{ data: { storage_key: string; verified: boolean } | null; error: unknown }>;
}

export interface ArtifactUrlDeps {
	runtime: PublishingRuntime;
	resolveCaller: (request: Request) => Promise<{
		userId: string | null;
		findArtifact: (
			artifactId: string
		) => Promise<{ data: ArtifactLookupRow | null; error: unknown }>;
	} | null>;
	createAdmin: () => ArtifactUrlAdmin;
	now?: () => Date;
}

export async function handleArtifactUrl(
	request: Request,
	deps: ArtifactUrlDeps
): Promise<Response> {
	if (request.method === 'OPTIONS') return json({ ok: true });
	if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

	const runtime = deps.runtime;
	if (!runtime.status.enabled || !runtime.s3) {
		return json({ ok: false, error: 'publishing_disabled' }, 503);
	}

	const body = await readJson(request, 16_384);
	if (!body || !isUuid(body.artifact_id)) {
		return json({ ok: false, error: 'invalid_payload' }, 400);
	}

	const caller = await deps.resolveCaller(request);
	if (!caller) return json({ ok: false, error: 'unavailable' }, 503);

	const { data: artifact, error: artifactErr } = await caller.findArtifact(body.artifact_id);
	if (artifactErr) {
		console.error('artifact-url lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}
	if (!artifact) return json({ ok: false, error: 'artifact_not_found' }, 404);

	const admin = deps.createAdmin();
	const [projectRes, staffRes] = await Promise.all([
		admin.findProject(artifact.project_id),
		caller.userId
			? admin.findUserRole(caller.userId)
			: Promise.resolve({ data: null, error: null })
	]);

	if (projectRes.error || staffRes.error) {
		console.error('artifact-url project/staff lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}
	const project = projectRes.data;
	if (!project) return json({ ok: false, error: 'artifact_not_found' }, 404);

	const isStaff = staffRes.data?.role === 'moderator' || staffRes.data?.role === 'admin';
	if (project.status === 'halted' && !isStaff) {
		return json({ ok: false, error: 'project_halted' }, 451);
	}
	if (project.status === 'draft' && project.owner_id !== caller.userId && !isStaff) {
		return json({ ok: false, error: 'artifact_not_found' }, 404);
	}

	if (artifact.takedown_state !== 'live' && artifact.takedown_state !== 'restored') {
		return json(
			{
				ok: false,
				error: 'artifact_unavailable',
				takedown_state: artifact.takedown_state,
				takedown_notice: artifact.takedown_notice
			},
			451
		);
	}

	const { data: blob, error: blobErr } = await admin.findBlob(artifact.oid);
	if (blobErr) {
		console.error('artifact-url blob lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}
	if (!blob || !blob.verified) {
		return json({ ok: false, error: 'blob_unavailable' }, 404);
	}

	const filename = basenameFromPath(artifact.path);
	const signed = await presignGetObject(runtime.s3, {
		key: blob.storage_key,
		filename,
		expiresSeconds: runtime.presignTtlSeconds,
		now: deps.now?.()
	});

	return json({
		ok: true,
		url: signed.url,
		filename,
		size_bytes: Number(artifact.size_bytes),
		sha256: artifact.oid,
		expires_at: signed.expiresAt
	});
}
