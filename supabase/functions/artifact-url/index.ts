// supabase/functions/artifact-url/index.ts
// Issues a short-lived SigV4 presigned GET URL for a published artifact after
// enforcing RLS visibility, project status, and takedown state. Accepts POST
// with optional Bearer Authorization header (never JWTs in query strings).

import { adminClient, optionalUserClient } from '../_shared/admin.ts';
import { isUuid, json, readJson } from '../_shared/http.ts';
import { basenameFromPath, readPublishingRuntime } from '../_shared/publishing.ts';
import { presignGetObject } from '../_shared/s3.ts';

Deno.serve(async (request) => {
	if (request.method === 'OPTIONS') return json({ ok: true });
	if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

	const runtime = readPublishingRuntime();
	if (!runtime.status.enabled || !runtime.s3) {
		return json({ ok: false, error: 'publishing_disabled' }, 503);
	}

	const body = await readJson(request, 16_384);
	if (!body || !isUuid(body.artifact_id)) {
		return json({ ok: false, error: 'invalid_payload' }, 400);
	}

	const caller = await optionalUserClient(request);
	if (!caller) return json({ ok: false, error: 'unavailable' }, 503);

	const { data: artifact, error: artifactErr } = await caller.client
		.from('published_artifacts')
		.select('id, project_id, path, oid, size_bytes, takedown_state, takedown_notice')
		.eq('id', body.artifact_id)
		.maybeSingle();

	if (artifactErr) {
		console.error('artifact-url lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}
	if (!artifact) return json({ ok: false, error: 'artifact_not_found' }, 404);

	const admin = adminClient();
	const [projectRes, staffRes] = await Promise.all([
		admin
			.from('projects')
			.select('id, owner_id, status')
			.eq('id', artifact.project_id)
			.maybeSingle(),
		caller.userId
			? admin.from('users').select('role').eq('id', caller.userId).maybeSingle()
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

	const { data: blob, error: blobErr } = await admin
		.from('object_blobs')
		.select('storage_key, verified')
		.eq('oid', artifact.oid)
		.maybeSingle();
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
		expiresSeconds: runtime.presignTtlSeconds
	});

	return json({
		ok: true,
		url: signed.url,
		filename,
		size_bytes: Number(artifact.size_bytes),
		sha256: artifact.oid,
		expires_at: signed.expiresAt
	});
});
