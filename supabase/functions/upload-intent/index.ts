// supabase/functions/upload-intent/index.ts
// Authenticates the project lead, checks upload size bounds, per-project quota,
// and global content-addressed deduplication, records an upload intent, and
// issues a short-lived SigV4 presigned PUT URL when the blob is new.

import { adminClient, requireUserId } from '../_shared/admin.ts';
import { asString, isUuid, json, readJson } from '../_shared/http.ts';
import {
	blobStorageKey,
	isArtifactKind,
	isSha256Hex,
	readPublishingRuntime,
	sanitizeArtifactPath,
	sanitizeDeclaredMime
} from '../_shared/publishing.ts';
import { presignPutObject } from '../_shared/s3.ts';

Deno.serve(async (request) => {
	if (request.method === 'OPTIONS') return json({ ok: true });
	if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

	const runtime = readPublishingRuntime();
	if (!runtime.status.enabled || !runtime.s3) {
		return json({ ok: false, error: 'publishing_disabled' }, 503);
	}

	const userId = await requireUserId(request);
	if (!userId) return json({ ok: false, error: 'sign_in' }, 401);

	const body = await readJson(request, 32_768);
	if (!body) return json({ ok: false, error: 'invalid_payload' }, 400);

	const projectId = body.project_id;
	const path = sanitizeArtifactPath(body.path);
	const kind = body.kind;
	const rawSha = asString(body.sha256)?.toLowerCase() ?? null;
	const sizeBytes = body.size_bytes;
	const declaredMime = sanitizeDeclaredMime(body.declared_mime);
	const clientKind = body.client_kind === 'desktop' ? 'desktop' : 'web';

	if (
		!isUuid(projectId) ||
		!path ||
		!isArtifactKind(kind) ||
		!isSha256Hex(rawSha) ||
		typeof sizeBytes !== 'number' ||
		!Number.isSafeInteger(sizeBytes) ||
		sizeBytes < 1
	) {
		return json({ ok: false, error: 'invalid_payload' }, 400);
	}

	const maxBytes =
		clientKind === 'desktop'
			? runtime.status.desktop_upload_max_bytes
			: runtime.status.web_upload_max_bytes;
	if (sizeBytes > maxBytes) {
		return json({ ok: false, error: 'file_too_large', max_bytes: maxBytes }, 413);
	}

	const admin = adminClient();
	const { data: project, error: projectErr } = await admin
		.from('projects')
		.select('id, owner_id, status')
		.eq('id', projectId)
		.maybeSingle();
	if (projectErr) {
		console.error('upload-intent project lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}
	if (!project) return json({ ok: false, error: 'project_not_found' }, 404);
	if (project.owner_id !== userId) return json({ ok: false, error: 'forbidden' }, 403);
	if (project.status === 'halted') return json({ ok: false, error: 'project_halted' }, 409);

	const now = new Date();
	const nowIso = now.toISOString();
	const [artifactsRes, pendingRes, blobRes] = await Promise.all([
		admin.from('published_artifacts').select('oid, size_bytes').eq('project_id', projectId),
		admin
			.from('uploads')
			.select('sha256, declared_size')
			.eq('project_id', projectId)
			.in('status', ['uploading', 'verifying'])
			.gt('expires_at', nowIso),
		admin.from('object_blobs').select('oid, size_bytes, verified').eq('oid', rawSha).maybeSingle()
	]);

	if (artifactsRes.error || pendingRes.error || blobRes.error) {
		console.error('upload-intent quota/dedup lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}

	const projectBlobs = new Map<string, number>();
	for (const row of artifactsRes.data ?? []) {
		projectBlobs.set(row.oid, Math.max(projectBlobs.get(row.oid) ?? 0, Number(row.size_bytes)));
	}
	for (const row of pendingRes.data ?? []) {
		projectBlobs.set(
			row.sha256,
			Math.max(projectBlobs.get(row.sha256) ?? 0, Number(row.declared_size))
		);
	}

	let usedBytes = 0;
	for (const bytes of projectBlobs.values()) usedBytes += bytes;
	const addedBytes = projectBlobs.has(rawSha) ? 0 : sizeBytes;
	if (usedBytes + addedBytes > runtime.status.project_quota_bytes) {
		return json(
			{
				ok: false,
				error: 'quota_exceeded',
				used_bytes: usedBytes,
				quota_bytes: runtime.status.project_quota_bytes
			},
			413
		);
	}

	const existingBlob = blobRes.data;
	if (existingBlob?.verified && Number(existingBlob.size_bytes) !== sizeBytes) {
		return json({ ok: false, error: 'size_mismatch' }, 409);
	}

	const deduped = Boolean(existingBlob?.verified && Number(existingBlob.size_bytes) === sizeBytes);
	const expiresAt = new Date(now.getTime() + runtime.uploadIntentTtlSeconds * 1000).toISOString();

	const { data: uploadRow, error: insertErr } = await admin
		.from('uploads')
		.insert({
			project_id: projectId,
			declared_by: userId,
			sha256: rawSha,
			declared_size: sizeBytes,
			observed_size: deduped ? sizeBytes : null,
			path,
			kind,
			declared_mime: declaredMime,
			status: deduped ? 'verifying' : 'uploading',
			expires_at: expiresAt
		})
		.select('id, expires_at')
		.single();

	if (insertErr || !uploadRow) {
		console.error('upload-intent insert failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}

	if (deduped) {
		return json({
			ok: true,
			upload_id: uploadRow.id,
			deduped: true,
			expires_at: uploadRow.expires_at
		});
	}

	const signed = await presignPutObject(runtime.s3, {
		key: blobStorageKey(rawSha),
		sizeBytes,
		sha256Hex: rawSha,
		expiresSeconds: runtime.uploadIntentTtlSeconds,
		now
	});

	return json({
		ok: true,
		upload_id: uploadRow.id,
		deduped: false,
		upload_url: signed.url,
		method: signed.method,
		required_headers: signed.requiredHeaders,
		expires_at: signed.expiresAt
	});
});
