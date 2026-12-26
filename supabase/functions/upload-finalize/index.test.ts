// supabase/functions/upload-finalize/index.test.ts
import {
	createUploadFinalizeHandler,
	planCarriedForwardArtifacts,
	type ArtifactInsertRow,
	type ArtifactRow,
	type CarryForwardCandidate,
	type ProjectRecord,
	type UploadFinalizeStore,
	type UploadRecord
} from './handler.ts';
import type { PublishingRuntime } from '../_shared/publishing.ts';

function assertEquals<T>(actual: T, expected: T, label = ''): void {
	const a = JSON.stringify(actual);
	const b = JSON.stringify(expected);
	if (a !== b) {
		throw new Error(`${label ? `${label}: ` : ''}expected ${b}, got ${a}`);
	}
}

const ENABLED_RUNTIME: PublishingRuntime = {
	status: {
		enabled: true,
		moderation_enabled: true,
		web_upload_max_bytes: 104_857_600,
		desktop_upload_max_bytes: 5_368_709_120,
		project_quota_bytes: 1_073_741_824
	},
	s3: {
		endpoint: 'https://example.r2.cloudflarestorage.com',
		region: 'auto',
		bucket: 'stoa-objects-test',
		accessKeyId: 'test-access-key',
		secretAccessKey: 'test-secret-key',
		forcePathStyle: true,
		storageProfile: 'r2'
	},
	presignTtlSeconds: 120,
	uploadIntentTtlSeconds: 900
};

const USER_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const UPLOAD_ID = '33333333-3333-4333-8333-333333333333';
const OID_NEW = 'a'.repeat(64);
const OID_DATASET = 'b'.repeat(64);
const OID_TAKEDOWN = 'c'.repeat(64);
const OID_BLOCKED_EARLIER = 'd'.repeat(64);
const COMMIT_REV2 = '2'.repeat(40);
const COMMIT_DRAFT = '3'.repeat(40);

function makeUpload(overrides: Partial<UploadRecord> = {}): UploadRecord {
	return {
		id: UPLOAD_ID,
		project_id: PROJECT_ID,
		declared_by: USER_ID,
		sha256: OID_NEW,
		declared_size: 512,
		path: 'manuscript/manuscript.md',
		kind: 'manuscript',
		declared_mime: 'text/markdown',
		status: 'uploading',
		expires_at: '2026-12-26T00:00:00.000Z',
		...overrides
	};
}

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
	return {
		id: PROJECT_ID,
		owner_id: USER_ID,
		status: 'active',
		license: 'cc-by-4.0',
		language_code: 'en',
		published_at: '2026-12-24T00:00:00.000Z',
		...overrides
	};
}

function makePost(body: unknown): Request {
	return new Request('https://example.supabase.co/functions/v1/upload-finalize', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			authorization: 'Bearer user-jwt'
		},
		body: JSON.stringify(body)
	});
}

function createFakeStore(options: {
	upload?: UploadRecord | null;
	project?: ProjectRecord | null;
	blobVerified?: boolean;
	latestCommitHash?: string | null;
	latestPublishedCommitHash?: string | null;
	commitArtifacts?: Record<string, CarryForwardCandidate[]>;
	blockedOids?: string[];
	commits?: Set<string>;
	existingArtifact?: ArtifactRow | null;
}) {
	const createdCommits: Array<{ commitHash: string; parentHash: string | null; summary: string }> = [];
	const insertedBatches: ArtifactInsertRow[][] = [];
	const statusUpdates: Array<{ status: string; observedSize?: number | null }> = [];
	const lfsUpserts: Array<{ oid: string; sizeBytes: number }> = [];

	const store: UploadFinalizeStore = {
		async getUpload() {
			return options.upload === undefined ? makeUpload() : options.upload;
		},
		async updateUploadStatus(_id, status, observedSize) {
			statusUpdates.push({ status, observedSize });
		},
		async getProject() {
			return options.project === undefined ? makeProject() : options.project;
		},
		async getBlob(oid) {
			if (!options.blobVerified) return null;
			return { oid, size_bytes: 512, verified: true };
		},
		async upsertVerifiedBlob() {},
		async hasCommit(_projectId, commitHash) {
			return options.commits?.has(commitHash) ?? false;
		},
		async getLatestCommitHash() {
			return options.latestCommitHash ?? null;
		},
		async getLatestPublishedCommitHash() {
			return options.latestPublishedCommitHash ?? null;
		},
		async createCommit(input) {
			createdCommits.push({
				commitHash: input.commitHash,
				parentHash: input.parentHash,
				summary: input.summary
			});
		},
		async getExistingArtifact() {
			return options.existingArtifact ?? null;
		},
		async listCommitArtifacts(_projectId, commitHash) {
			return options.commitArtifacts?.[commitHash] ?? [];
		},
		async listBlockedOids() {
			return new Set(options.blockedOids ?? []);
		},
		async upsertLfsObject(_projectId, oid, sizeBytes) {
			lfsUpserts.push({ oid, sizeBytes });
		},
		async insertArtifacts(rows) {
			insertedBatches.push(rows);
			return rows.map((row, idx) => ({
				...row,
				id: `44444444-4444-4444-8444-44444444440${idx}`,
				created_at: '2026-12-25T22:00:00.000Z'
			}));
		}
	};

	return { store, createdCommits, insertedBatches, statusUpdates, lfsUpserts };
}

Deno.test('planCarriedForwardArtifacts carries live/restored files while filtering replaced, taken-down, and blocked blobs', () => {
	const planned = planCarriedForwardArtifacts({
		projectId: PROJECT_ID,
		newCommitHash: '9'.repeat(40),
		uploadedPath: 'manuscript/manuscript.md',
		baseArtifacts: [
			{
				path: 'manuscript/manuscript.md',
				oid: '0'.repeat(64),
				size_bytes: 400,
				declared_mime: 'text/markdown',
				kind: 'manuscript',
				takedown_state: 'live'
			},
			{
				path: 'datasets/field-observations-2026.csv',
				oid: OID_DATASET,
				size_bytes: 364,
				declared_mime: 'text/csv',
				kind: 'dataset',
				takedown_state: 'live'
			},
			{
				path: 'supplements/restored-notes.txt',
				oid: 'e'.repeat(64),
				size_bytes: 120,
				declared_mime: 'text/plain',
				kind: 'supplement',
				takedown_state: 'restored'
			},
			{
				path: 'supplements/removed.pdf',
				oid: OID_TAKEDOWN,
				size_bytes: 256,
				declared_mime: 'application/pdf',
				kind: 'supplement',
				takedown_state: 'taken_down'
			},
			{
				path: 'datasets/blocked-elsewhere.csv',
				oid: OID_BLOCKED_EARLIER,
				size_bytes: 90,
				declared_mime: 'text/csv',
				kind: 'dataset',
				takedown_state: 'live'
			}
		],
		blockedOids: new Set([OID_BLOCKED_EARLIER]),
		effectiveLicense: 'cc-by-4.0',
		effectiveLanguage: 'en'
	});

	assertEquals(planned.length, 2, 'only unchanged live/restored non-blocked files carry forward');
	assertEquals(planned[0].path, 'datasets/field-observations-2026.csv');
	assertEquals(planned[0].oid, OID_DATASET);
	assertEquals(planned[0].takedown_state, 'live');
	assertEquals(planned[1].path, 'supplements/restored-notes.txt');
});

Deno.test('single-file web snapshot carries forward live desktop datasets even across an intermediate draft commit', async () => {
	const fake = createFakeStore({
		blobVerified: true,
		latestCommitHash: COMMIT_DRAFT,
		latestPublishedCommitHash: COMMIT_REV2,
		commitArtifacts: {
			[COMMIT_REV2]: [
				{
					path: 'manuscript/manuscript.md',
					oid: '1'.repeat(64),
					size_bytes: 486,
					declared_mime: 'text/markdown',
					kind: 'manuscript',
					takedown_state: 'live'
				},
				{
					path: 'datasets/field-observations-2026.csv',
					oid: OID_DATASET,
					size_bytes: 364,
					declared_mime: 'text/csv',
					kind: 'dataset',
					takedown_state: 'live'
				},
				{
					path: 'supplements/under-review.pdf',
					oid: OID_TAKEDOWN,
					size_bytes: 300,
					declared_mime: 'application/pdf',
					kind: 'supplement',
					takedown_state: 'under_review'
				}
			]
		}
	});

	const handler = createUploadFinalizeHandler({
		readRuntime: () => ENABLED_RUNTIME,
		requireUserId: async () => USER_ID,
		verifyIntegrity: async () => ({ ok: true, observedSize: 512, verifiedVia: 'head_checksum' }),
		store: fake.store,
		now: () => new Date('2026-12-25T22:00:00.000Z')
	});

	const response = await handler(
		makePost({
			upload_id: UPLOAD_ID,
			license: 'cc-by-4.0',
			language_code: 'en',
			commit_summary: 'Published manuscript snapshot'
		})
	);
	assertEquals(response.status, 200);
	const body = await response.json();
	assertEquals(body.ok, true);
	assertEquals(body.carried_forward_count, 1);
	assertEquals(body.artifact.path, 'manuscript/manuscript.md');
	assertEquals(fake.createdCommits.length, 1);
	assertEquals(fake.createdCommits[0].parentHash, COMMIT_DRAFT, 'preserves latest git parent_hash');
	assertEquals(fake.insertedBatches.length, 1, 'atomic single multi-row insert');
	assertEquals(
		fake.insertedBatches[0].map((row) => row.path),
		['manuscript/manuscript.md', 'datasets/field-observations-2026.csv']
	);
	assertEquals(fake.statusUpdates.at(-1)?.status, 'verified');
});

Deno.test('desktop publish with explicit commit_hash does not carry forward files from prior commits', async () => {
	const explicitCommit = '5'.repeat(40);
	const fake = createFakeStore({
		blobVerified: true,
		commits: new Set([explicitCommit]),
		latestPublishedCommitHash: COMMIT_REV2,
		commitArtifacts: {
			[COMMIT_REV2]: [
				{
					path: 'datasets/field-observations-2026.csv',
					oid: OID_DATASET,
					size_bytes: 364,
					declared_mime: 'text/csv',
					kind: 'dataset',
					takedown_state: 'live'
				}
			]
		}
	});

	const handler = createUploadFinalizeHandler({
		readRuntime: () => ENABLED_RUNTIME,
		requireUserId: async () => USER_ID,
		verifyIntegrity: async () => ({ ok: true, observedSize: 512, verifiedVia: 'head_checksum' }),
		store: fake.store,
		now: () => new Date('2026-12-25T22:00:00.000Z')
	});

	const response = await handler(
		makePost({
			upload_id: UPLOAD_ID,
			commit_hash: explicitCommit,
			license: 'cc-by-4.0',
			language_code: 'en'
		})
	);
	assertEquals(response.status, 200);
	const body = await response.json();
	assertEquals(body.ok, true);
	assertEquals(body.carried_forward_count, 0);
	assertEquals(fake.createdCommits.length, 0);
	assertEquals(fake.insertedBatches[0].map((row) => row.path), ['manuscript/manuscript.md']);
});

Deno.test('rejects license changes after first publication with license_locked', async () => {
	const fake = createFakeStore({ blobVerified: true });
	const handler = createUploadFinalizeHandler({
		readRuntime: () => ENABLED_RUNTIME,
		requireUserId: async () => USER_ID,
		verifyIntegrity: async () => ({ ok: true, observedSize: 512, verifiedVia: 'head_checksum' }),
		store: fake.store,
		now: () => new Date('2026-12-25T22:00:00.000Z')
	});

	const response = await handler(
		makePost({
			upload_id: UPLOAD_ID,
			license: 'cc0-1.0'
		})
	);
	assertEquals(response.status, 409);
	assertEquals((await response.json()).error, 'license_locked');
});
