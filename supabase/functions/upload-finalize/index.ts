// supabase/functions/upload-finalize/index.ts
// Verifies the uploaded blob in S3/R2 (HEAD size + SHA-256 checksum header, or
// bounded streaming SHA-256 fallback), marks object_blobs and lfs_objects
// verified via service_role, optionally records a lightweight web revision in
// public.commits, and publishes the published_artifacts row.

import { adminClient, requireUserId } from '../_shared/admin.ts';
import { asString, isUuid, json, readJson } from '../_shared/http.ts';
import {
	basenameFromPath,
	blobStorageKey,
	computeWebRevisionHash,
	isCommitHash,
	isLanguageCode,
	isProjectLicense,
	readPublishingRuntime
} from '../_shared/publishing.ts';
import { verifyObjectIntegrity } from '../_shared/s3.ts';

const ARTIFACT_COLUMNS =
	'id, project_id, commit_hash, path, oid, size_bytes, declared_mime, kind, license, language_code, takedown_state, takedown_notice, created_at';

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
	if (!body || !isUuid(body.upload_id)) {
		return json({ ok: false, error: 'invalid_payload' }, 400);
	}

	const uploadId = body.upload_id;
	const requestedCommit = body.commit_hash === undefined || body.commit_hash === null
		? null
		: asString(body.commit_hash)?.toLowerCase() ?? null;
	if (body.commit_hash !== undefined && body.commit_hash !== null && !isCommitHash(requestedCommit)) {
		return json({ ok: false, error: 'invalid_commit_hash' }, 400);
	}

	const rawSummary = asString(body.commit_summary);
	const commitSummary = rawSummary ? rawSummary.slice(0, 240) : null;

	const requestedLicense =
		body.license === undefined || body.license === null ? null : body.license;
	if (requestedLicense !== null && !isProjectLicense(requestedLicense)) {
		return json({ ok: false, error: 'invalid_license' }, 400);
	}

	const rawLang =
		body.language_code === undefined || body.language_code === null
			? null
			: asString(body.language_code)?.toLowerCase() ?? null;
	if (body.language_code !== undefined && body.language_code !== null && !isLanguageCode(rawLang)) {
		return json({ ok: false, error: 'invalid_language_code' }, 400);
	}

	const admin = adminClient();
	const { data: upload, error: uploadErr } = await admin
		.from('uploads')
		.select('id, project_id, declared_by, sha256, declared_size, path, kind, declared_mime, status, expires_at')
		.eq('id', uploadId)
		.maybeSingle();

	if (uploadErr) {
		console.error('upload-finalize lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}
	if (!upload) return json({ ok: false, error: 'upload_not_found' }, 404);
	if (upload.declared_by !== userId) return json({ ok: false, error: 'forbidden' }, 403);
	if (upload.status === 'verified') return json({ ok: false, error: 'already_finalized' }, 409);
	if (upload.status !== 'uploading' && upload.status !== 'verifying') {
		return json({ ok: false, error: 'upload_not_pending' }, 409);
	}

	if (new Date(upload.expires_at).getTime() <= Date.now()) {
		await admin.from('uploads').update({ status: 'expired' }).eq('id', uploadId);
		return json({ ok: false, error: 'upload_expired' }, 410);
	}

	const { data: project, error: projectErr } = await admin
		.from('projects')
		.select('id, owner_id, status, license, language_code, published_at')
		.eq('id', upload.project_id)
		.maybeSingle();
	if (projectErr) {
		console.error('upload-finalize project lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}
	if (!project) return json({ ok: false, error: 'project_not_found' }, 404);
	if (project.owner_id !== userId) return json({ ok: false, error: 'forbidden' }, 403);
	if (project.status === 'halted') return json({ ok: false, error: 'project_halted' }, 409);

	if (project.published_at !== null) {
		if (requestedLicense !== null && requestedLicense !== project.license) {
			return json({ ok: false, error: 'license_locked' }, 409);
		}
		if (rawLang !== null && rawLang !== project.language_code) {
			return json({ ok: false, error: 'language_locked' }, 409);
		}
	}

	const effectiveLicense = project.license ?? requestedLicense;
	if (!effectiveLicense) {
		return json({ ok: false, error: 'license_required' }, 400);
	}
	const effectiveLanguage =
		project.published_at !== null ? project.language_code : (rawLang ?? project.language_code ?? 'en');

	const storageKey = blobStorageKey(upload.sha256);
	const expectedSize = Number(upload.declared_size);

	const { data: existingBlob, error: blobErr } = await admin
		.from('object_blobs')
		.select('oid, size_bytes, verified')
		.eq('oid', upload.sha256)
		.maybeSingle();
	if (blobErr) {
		console.error('upload-finalize blob lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}

	const alreadyVerified = Boolean(
		existingBlob?.verified && Number(existingBlob.size_bytes) === expectedSize
	);

	if (!alreadyVerified) {
		await admin.from('uploads').update({ status: 'verifying' }).eq('id', uploadId);

		const integrity = await verifyObjectIntegrity(runtime.s3, {
			key: storageKey,
			expectedSha256Hex: upload.sha256,
			expectedSizeBytes: expectedSize
		});

		if (!integrity.ok) {
			await admin
				.from('uploads')
				.update({ status: 'rejected', observed_size: integrity.observedSize })
				.eq('id', uploadId);
			const status = integrity.reason === 'upstream_error' ? 502 : 422;
			return json({ ok: false, error: integrity.reason }, status);
		}

		const { error: upsertBlobErr } = await admin.from('object_blobs').upsert(
			{
				oid: upload.sha256,
				size_bytes: expectedSize,
				storage_profile: runtime.s3.storageProfile,
				storage_key: storageKey,
				verified: true,
				verified_at: new Date().toISOString()
			},
			{ onConflict: 'oid' }
		);
		if (upsertBlobErr) {
			console.error('upload-finalize object_blobs upsert failed');
			return json({ ok: false, error: 'unavailable' }, 502);
		}
	}

	let commitHash = requestedCommit;
	if (commitHash) {
		const { data: commitRow, error: commitErr } = await admin
			.from('commits')
			.select('commit_hash')
			.eq('project_id', upload.project_id)
			.eq('commit_hash', commitHash)
			.maybeSingle();
		if (commitErr) {
			console.error('upload-finalize commit lookup failed');
			return json({ ok: false, error: 'unavailable' }, 502);
		}
		if (!commitRow) return json({ ok: false, error: 'commit_not_found' }, 400);
	} else {
		const { data: latestCommit } = await admin
			.from('commits')
			.select('commit_hash')
			.eq('project_id', upload.project_id)
			.order('created_at', { ascending: false })
			.limit(1)
			.maybeSingle();

		commitHash = await computeWebRevisionHash(
			upload.project_id,
			upload.id,
			upload.sha256,
			upload.path
		);
		const summary = commitSummary ?? `Published ${basenameFromPath(upload.path)}`;
		const { error: createCommitErr } = await admin.from('commits').upsert(
			{
				project_id: upload.project_id,
				commit_hash: commitHash,
				parent_hash: latestCommit?.commit_hash ?? null,
				summary,
				author_id: userId,
				is_milestone: false
			},
			{ onConflict: 'project_id,commit_hash', ignoreDuplicates: true }
		);
		if (createCommitErr) {
			console.error('upload-finalize commit insert failed');
			return json({ ok: false, error: 'unavailable' }, 502);
		}
	}

	const { data: existingArtifact, error: existingArtifactErr } = await admin
		.from('published_artifacts')
		.select(ARTIFACT_COLUMNS)
		.eq('project_id', upload.project_id)
		.eq('commit_hash', commitHash)
		.eq('path', upload.path)
		.maybeSingle();
	if (existingArtifactErr) {
		console.error('upload-finalize existing artifact lookup failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}
	if (existingArtifact) {
		if (
			existingArtifact.takedown_state !== 'live' &&
			existingArtifact.takedown_state !== 'restored'
		) {
			return json({ ok: false, error: 'artifact_taken_down' }, 409);
		}
		if (existingArtifact.oid !== upload.sha256) {
			return json({ ok: false, error: 'artifact_already_exists' }, 409);
		}
		await admin
			.from('uploads')
			.update({ status: 'verified', observed_size: expectedSize })
			.eq('id', uploadId);
		return json({ ok: true, artifact: existingArtifact, commit_hash: commitHash });
	}

	const { error: lfsErr } = await admin.from('lfs_objects').upsert(
		{
			project_id: upload.project_id,
			oid: upload.sha256,
			size_bytes: expectedSize,
			verified: true
		},
		{ onConflict: 'project_id,oid' }
	);
	if (lfsErr) {
		console.error('upload-finalize lfs_objects upsert failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}

	const { data: artifact, error: artifactErr } = await admin
		.from('published_artifacts')
		.insert({
			project_id: upload.project_id,
			commit_hash: commitHash,
			path: upload.path,
			oid: upload.sha256,
			size_bytes: expectedSize,
			declared_mime: upload.declared_mime,
			kind: upload.kind,
			license: effectiveLicense,
			language_code: effectiveLanguage,
			takedown_state: 'live',
			takedown_notice: null
		})
		.select(ARTIFACT_COLUMNS)
		.single();

	if (artifactErr || !artifact) {
		console.error('upload-finalize published_artifacts upsert failed');
		return json({ ok: false, error: 'unavailable' }, 502);
	}

	await admin
		.from('uploads')
		.update({ status: 'verified', observed_size: expectedSize })
		.eq('id', uploadId);

	return json({ ok: true, artifact, commit_hash: commitHash });
});
