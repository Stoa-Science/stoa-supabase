// supabase/functions/upload-finalize/handler.ts
// Testable handler for upload-finalize: verifies the uploaded blob in S3/R2,
// marks object_blobs and lfs_objects verified via service_role, records a
// lightweight web revision when commit_hash is omitted, carries forward live
// unchanged artifacts from the latest published revision into cumulative web
// manifests, and publishes the published_artifacts rows.

import type { ArtifactKind, ProjectLicense, TakedownState } from '../_shared/vendor/types/index.ts';
import { adminClient, requireUserId } from '../_shared/admin.ts';
import { asString, isUuid, json, readJson } from '../_shared/http.ts';
import {
	basenameFromPath,
	blobStorageKey,
	computeWebRevisionHash,
	isCommitHash,
	isLanguageCode,
	isProjectLicense,
	readPublishingRuntime,
	type PublishingRuntime
} from '../_shared/publishing.ts';
import {
	verifyObjectIntegrity,
	type S3Config,
	type VerifyObjectIntegrityResult
} from '../_shared/s3.ts';

export const ARTIFACT_COLUMNS =
	'id, project_id, commit_hash, path, oid, size_bytes, declared_mime, kind, license, language_code, takedown_state, takedown_notice, created_at';

export const MAX_CARRIED_ARTIFACTS = 200;

export interface UploadRecord {
	id: string;
	project_id: string;
	declared_by: string;
	sha256: string;
	declared_size: number;
	path: string;
	kind: ArtifactKind;
	declared_mime: string | null;
	status: string;
	expires_at: string;
}

export interface ProjectRecord {
	id: string;
	owner_id: string;
	status: string;
	license: ProjectLicense | null;
	language_code: string | null;
	published_at: string | null;
}

export interface BlobRecord {
	oid: string;
	size_bytes: number;
	verified: boolean;
}

export interface ArtifactRow {
	id: string;
	project_id: string;
	commit_hash: string;
	path: string;
	oid: string;
	size_bytes: number;
	declared_mime: string | null;
	kind: ArtifactKind;
	license: ProjectLicense;
	language_code: string;
	takedown_state: TakedownState;
	takedown_notice: string | null;
	created_at: string;
}

export interface ArtifactInsertRow {
	project_id: string;
	commit_hash: string;
	path: string;
	oid: string;
	size_bytes: number;
	declared_mime: string | null;
	kind: ArtifactKind;
	license: ProjectLicense;
	language_code: string;
	takedown_state: 'live';
	takedown_notice: null;
}

export interface CarryForwardCandidate {
	path: string;
	oid: string;
	size_bytes: number;
	declared_mime: string | null;
	kind: ArtifactKind;
	takedown_state: TakedownState;
}

export interface UploadFinalizeStore {
	getUpload(uploadId: string): Promise<UploadRecord | null>;
	updateUploadStatus(uploadId: string, status: string, observedSize?: number | null): Promise<void>;
	getProject(projectId: string): Promise<ProjectRecord | null>;
	getBlob(oid: string): Promise<BlobRecord | null>;
	upsertVerifiedBlob(input: {
		oid: string;
		sizeBytes: number;
		storageProfile: string;
		storageKey: string;
		verifiedAt: string;
	}): Promise<void>;
	hasCommit(projectId: string, commitHash: string): Promise<boolean>;
	getLatestCommitHash(projectId: string): Promise<string | null>;
	getLatestPublishedCommitHash(projectId: string, excludeCommitHash: string): Promise<string | null>;
	createCommit(input: {
		projectId: string;
		commitHash: string;
		parentHash: string | null;
		summary: string;
		authorId: string;
	}): Promise<void>;
	getExistingArtifact(
		projectId: string,
		commitHash: string,
		path: string
	): Promise<ArtifactRow | null>;
	listCommitArtifacts(projectId: string, commitHash: string): Promise<CarryForwardCandidate[]>;
	listBlockedOids(projectId: string): Promise<Set<string>>;
	upsertLfsObject(projectId: string, oid: string, sizeBytes: number): Promise<void>;
	insertArtifacts(rows: ArtifactInsertRow[]): Promise<ArtifactRow[]>;
}

export interface UploadFinalizeDeps {
	readRuntime: () => PublishingRuntime;
	requireUserId: (request: Request) => Promise<string | null>;
	verifyIntegrity: (
		s3: S3Config,
		input: { key: string; expectedSha256Hex: string; expectedSizeBytes: number }
	) => Promise<VerifyObjectIntegrityResult>;
	store: UploadFinalizeStore;
	now?: () => Date;
}

function normalizePathKey(raw: string): string {
	return raw.replaceAll('\\', '/').trim().replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Plan live/restored artifacts to carry forward from the latest published revision
 * into a new single-file web snapshot. Never resurrects under_review or taken_down
 * artifacts or any blob currently blocked by moderation on the project.
 */
export function planCarriedForwardArtifacts(input: {
	projectId: string;
	newCommitHash: string;
	uploadedPath: string;
	baseArtifacts: readonly CarryForwardCandidate[];
	blockedOids: ReadonlySet<string>;
	effectiveLicense: ProjectLicense;
	effectiveLanguage: string;
	maxCarried?: number;
}): ArtifactInsertRow[] {
	const uploadedKey = normalizePathKey(input.uploadedPath);
	const seenPaths = new Set<string>([uploadedKey]);
	const limit = input.maxCarried ?? MAX_CARRIED_ARTIFACTS;
	const rows: ArtifactInsertRow[] = [];

	for (const candidate of input.baseArtifacts) {
		if (rows.length >= limit) break;
		if (candidate.takedown_state !== 'live' && candidate.takedown_state !== 'restored') continue;
		if (input.blockedOids.has(candidate.oid)) continue;
		const key = normalizePathKey(candidate.path);
		if (!key || seenPaths.has(key)) continue;
		seenPaths.add(key);

		rows.push({
			project_id: input.projectId,
			commit_hash: input.newCommitHash,
			path: candidate.path,
			oid: candidate.oid,
			size_bytes: Number(candidate.size_bytes),
			declared_mime: candidate.declared_mime,
			kind: candidate.kind,
			license: input.effectiveLicense,
			language_code: input.effectiveLanguage,
			takedown_state: 'live',
			takedown_notice: null
		});
	}

	return rows;
}

export function createSupabaseUploadFinalizeStore(): UploadFinalizeStore {
	const admin = adminClient();

	return {
		async getUpload(uploadId) {
			const { data, error } = await admin
				.from('uploads')
				.select(
					'id, project_id, declared_by, sha256, declared_size, path, kind, declared_mime, status, expires_at'
				)
				.eq('id', uploadId)
				.maybeSingle();
			if (error) throw new Error('upload_lookup_failed');
			return (data as UploadRecord | null) ?? null;
		},

		async updateUploadStatus(uploadId, status, observedSize) {
			const patch: Record<string, unknown> = { status };
			if (observedSize !== undefined) patch.observed_size = observedSize;
			const { error } = await admin.from('uploads').update(patch).eq('id', uploadId);
			if (error) throw new Error('upload_update_failed');
		},

		async getProject(projectId) {
			const { data, error } = await admin
				.from('projects')
				.select('id, owner_id, status, license, language_code, published_at')
				.eq('id', projectId)
				.maybeSingle();
			if (error) throw new Error('project_lookup_failed');
			return (data as ProjectRecord | null) ?? null;
		},

		async getBlob(oid) {
			const { data, error } = await admin
				.from('object_blobs')
				.select('oid, size_bytes, verified')
				.eq('oid', oid)
				.maybeSingle();
			if (error) throw new Error('blob_lookup_failed');
			return (data as BlobRecord | null) ?? null;
		},

		async upsertVerifiedBlob(input) {
			const { error } = await admin.from('object_blobs').upsert(
				{
					oid: input.oid,
					size_bytes: input.sizeBytes,
					storage_profile: input.storageProfile,
					storage_key: input.storageKey,
					verified: true,
					verified_at: input.verifiedAt
				},
				{ onConflict: 'oid' }
			);
			if (error) throw new Error('blob_upsert_failed');
		},

		async hasCommit(projectId, commitHash) {
			const { data, error } = await admin
				.from('commits')
				.select('commit_hash')
				.eq('project_id', projectId)
				.eq('commit_hash', commitHash)
				.maybeSingle();
			if (error) throw new Error('commit_lookup_failed');
			return Boolean(data);
		},

		async getLatestCommitHash(projectId) {
			const { data, error } = await admin
				.from('commits')
				.select('commit_hash')
				.eq('project_id', projectId)
				.order('created_at', { ascending: false })
				.limit(1)
				.maybeSingle();
			if (error) throw new Error('latest_commit_lookup_failed');
			return (data as { commit_hash: string } | null)?.commit_hash ?? null;
		},

		async getLatestPublishedCommitHash(projectId, excludeCommitHash) {
			const { data, error } = await admin
				.from('published_artifacts')
				.select('commit_hash')
				.eq('project_id', projectId)
				.neq('commit_hash', excludeCommitHash)
				.in('takedown_state', ['live', 'restored'])
				.order('created_at', { ascending: false })
				.limit(1)
				.maybeSingle();
			if (error) throw new Error('latest_published_commit_lookup_failed');
			return (data as { commit_hash: string } | null)?.commit_hash ?? null;
		},

		async createCommit(input) {
			const { error } = await admin.from('commits').upsert(
				{
					project_id: input.projectId,
					commit_hash: input.commitHash,
					parent_hash: input.parentHash,
					summary: input.summary,
					author_id: input.authorId,
					is_milestone: false
				},
				{ onConflict: 'project_id,commit_hash', ignoreDuplicates: true }
			);
			if (error) throw new Error('commit_insert_failed');
		},

		async getExistingArtifact(projectId, commitHash, path) {
			const { data, error } = await admin
				.from('published_artifacts')
				.select(ARTIFACT_COLUMNS)
				.eq('project_id', projectId)
				.eq('commit_hash', commitHash)
				.eq('path', path)
				.maybeSingle();
			if (error) throw new Error('existing_artifact_lookup_failed');
			return (data as ArtifactRow | null) ?? null;
		},

		async listCommitArtifacts(projectId, commitHash) {
			const { data, error } = await admin
				.from('published_artifacts')
				.select('path, oid, size_bytes, declared_mime, kind, takedown_state')
				.eq('project_id', projectId)
				.eq('commit_hash', commitHash)
				.order('path', { ascending: true })
				.limit(MAX_CARRIED_ARTIFACTS + 1);
			if (error) throw new Error('commit_artifacts_lookup_failed');
			return (data as CarryForwardCandidate[] | null) ?? [];
		},

		async listBlockedOids(projectId) {
			const { data, error } = await admin
				.from('published_artifacts')
				.select('oid')
				.eq('project_id', projectId)
				.in('takedown_state', ['under_review', 'taken_down']);
			if (error) throw new Error('blocked_oids_lookup_failed');
			const blocked = new Set<string>();
			for (const row of (data as Array<{ oid: string }> | null) ?? []) {
				blocked.add(row.oid);
			}
			return blocked;
		},

		async upsertLfsObject(projectId, oid, sizeBytes) {
			const { error } = await admin.from('lfs_objects').upsert(
				{
					project_id: projectId,
					oid,
					size_bytes: sizeBytes,
					verified: true
				},
				{ onConflict: 'project_id,oid' }
			);
			if (error) throw new Error('lfs_upsert_failed');
		},

		async insertArtifacts(rows) {
			if (rows.length === 0) return [];
			const { data, error } = await admin
				.from('published_artifacts')
				.upsert(rows, { onConflict: 'project_id,commit_hash,path', ignoreDuplicates: true })
				.select(ARTIFACT_COLUMNS);
			if (error) throw new Error('published_artifacts_insert_failed');
			return (data as ArtifactRow[] | null) ?? [];
		}
	};
}

export function createUploadFinalizeHandler(deps: UploadFinalizeDeps) {
	const getNow = deps.now ?? (() => new Date());

	return async function handleUploadFinalize(request: Request): Promise<Response> {
		if (request.method === 'OPTIONS') return json({ ok: true });
		if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);

		const runtime = deps.readRuntime();
		if (!runtime.status.enabled || !runtime.s3) {
			return json({ ok: false, error: 'publishing_disabled' }, 503);
		}

		const userId = await deps.requireUserId(request);
		if (!userId) return json({ ok: false, error: 'sign_in' }, 401);

		const body = await readJson(request, 32_768);
		if (!body || !isUuid(body.upload_id)) {
			return json({ ok: false, error: 'invalid_payload' }, 400);
		}

		const uploadId = body.upload_id;
		const requestedCommit =
			body.commit_hash === undefined || body.commit_hash === null
				? null
				: asString(body.commit_hash)?.toLowerCase() ?? null;
		if (
			body.commit_hash !== undefined &&
			body.commit_hash !== null &&
			!isCommitHash(requestedCommit)
		) {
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

		try {
			const upload = await deps.store.getUpload(uploadId);
			if (!upload) return json({ ok: false, error: 'upload_not_found' }, 404);
			if (upload.declared_by !== userId) return json({ ok: false, error: 'forbidden' }, 403);
			if (upload.status === 'verified') return json({ ok: false, error: 'already_finalized' }, 409);
			if (upload.status !== 'uploading' && upload.status !== 'verifying') {
				return json({ ok: false, error: 'upload_not_pending' }, 409);
			}

			if (new Date(upload.expires_at).getTime() <= getNow().getTime()) {
				await deps.store.updateUploadStatus(uploadId, 'expired');
				return json({ ok: false, error: 'upload_expired' }, 410);
			}

			const project = await deps.store.getProject(upload.project_id);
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
				project.published_at !== null
					? (project.language_code ?? 'en')
					: (rawLang ?? project.language_code ?? 'en');

			const storageKey = blobStorageKey(upload.sha256);
			const expectedSize = Number(upload.declared_size);

			const existingBlob = await deps.store.getBlob(upload.sha256);
			const alreadyVerified = Boolean(
				existingBlob?.verified && Number(existingBlob.size_bytes) === expectedSize
			);

			if (!alreadyVerified) {
				await deps.store.updateUploadStatus(uploadId, 'verifying');

				const integrity = await deps.verifyIntegrity(runtime.s3, {
					key: storageKey,
					expectedSha256Hex: upload.sha256,
					expectedSizeBytes: expectedSize
				});

				if (!integrity.ok) {
					await deps.store.updateUploadStatus(uploadId, 'rejected', integrity.observedSize);
					const status = integrity.reason === 'upstream_error' ? 502 : 422;
					return json({ ok: false, error: integrity.reason }, status);
				}

				await deps.store.upsertVerifiedBlob({
					oid: upload.sha256,
					sizeBytes: expectedSize,
					storageProfile: runtime.s3.storageProfile,
					storageKey,
					verifiedAt: getNow().toISOString()
				});
			}

			let commitHash = requestedCommit;
			const isWebSnapshot = commitHash === null;
			if (commitHash) {
				const exists = await deps.store.hasCommit(upload.project_id, commitHash);
				if (!exists) return json({ ok: false, error: 'commit_not_found' }, 400);
			} else {
				const latestCommitHash = await deps.store.getLatestCommitHash(upload.project_id);
				commitHash = await computeWebRevisionHash(
					upload.project_id,
					upload.id,
					upload.sha256,
					upload.path
				);
				const parentHash =
					latestCommitHash && latestCommitHash !== commitHash ? latestCommitHash : null;
				const summary = commitSummary ?? `Published ${basenameFromPath(upload.path)}`;
				await deps.store.createCommit({
					projectId: upload.project_id,
					commitHash,
					parentHash,
					summary,
					authorId: userId
				});
			}

			let carriedForwardRows: ArtifactInsertRow[] = [];
			if (isWebSnapshot) {
				const baseCommitHash = await deps.store.getLatestPublishedCommitHash(
					upload.project_id,
					commitHash
				);
				if (baseCommitHash && baseCommitHash !== commitHash) {
					const [baseArtifacts, blockedOids] = await Promise.all([
						deps.store.listCommitArtifacts(upload.project_id, baseCommitHash),
						deps.store.listBlockedOids(upload.project_id)
					]);
					carriedForwardRows = planCarriedForwardArtifacts({
						projectId: upload.project_id,
						newCommitHash: commitHash,
						uploadedPath: upload.path,
						baseArtifacts,
						blockedOids,
						effectiveLicense,
						effectiveLanguage
					});
				}
			}

			const existingArtifact = await deps.store.getExistingArtifact(
				upload.project_id,
				commitHash,
				upload.path
			);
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
				if (carriedForwardRows.length > 0) {
					await deps.store.insertArtifacts(carriedForwardRows);
				}
				await deps.store.updateUploadStatus(uploadId, 'verified', expectedSize);
				return json({
					ok: true,
					artifact: existingArtifact,
					commit_hash: commitHash,
					carried_forward_count: carriedForwardRows.length
				});
			}

			await deps.store.upsertLfsObject(upload.project_id, upload.sha256, expectedSize);

			const mainRow: ArtifactInsertRow = {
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
			};

			const inserted = await deps.store.insertArtifacts([mainRow, ...carriedForwardRows]);
			const artifact =
				inserted.find((row) => row.path === upload.path) ??
				(await deps.store.getExistingArtifact(upload.project_id, commitHash, upload.path));

			if (!artifact) {
				console.error('upload-finalize published_artifacts insert returned no row');
				return json({ ok: false, error: 'unavailable' }, 502);
			}

			await deps.store.updateUploadStatus(uploadId, 'verified', expectedSize);

			return json({
				ok: true,
				artifact,
				commit_hash: commitHash,
				carried_forward_count: carriedForwardRows.length
			});
		} catch (caught) {
			console.error(caught instanceof Error ? caught.message : 'upload-finalize failed');
			return json({ ok: false, error: 'unavailable' }, 502);
		}
	};
}

export function createDefaultUploadFinalizeHandler() {
	return createUploadFinalizeHandler({
		readRuntime: readPublishingRuntime,
		requireUserId,
		verifyIntegrity: verifyObjectIntegrity,
		store: createSupabaseUploadFinalizeStore()
	});
}
