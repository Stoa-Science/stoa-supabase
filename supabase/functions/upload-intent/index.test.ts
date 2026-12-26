// supabase/functions/upload-intent/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { blobStorageKey, readPublishingEnv } from '../_shared/publishing.ts';
import { hexToBase64 } from '../_shared/s3.ts';
import {
	handleUploadIntent,
	type UploadInsertRow,
	type UploadIntentAdmin,
	type UploadIntentDeps
} from './handler.ts';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ID = '33333333-3333-4333-8333-333333333333';
const UPLOAD_ID = '44444444-4444-4444-8444-444444444444';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const FIXED_NOW = new Date('2026-12-26T12:00:00.000Z');

const PUBLISHING_ON = readPublishingEnv({
	STOA_PUBLISHING_ENABLED: 'true',
	STOA_OBJECT_STORE_ENDPOINT: 'https://objects.example.test',
	STOA_OBJECT_STORE_REGION: 'auto',
	STOA_OBJECT_STORE_BUCKET: 'stoa-test-bucket',
	STOA_OBJECT_STORE_ACCESS_KEY_ID: 'test-access-key',
	STOA_OBJECT_STORE_SECRET_ACCESS_KEY: 'test-secret-key',
	STOA_UPLOAD_INTENT_TTL_SECONDS: '900',
	STOA_WEB_UPLOAD_MAX_BYTES: '4096',
	STOA_DESKTOP_UPLOAD_MAX_BYTES: '16384',
	STOA_PROJECT_QUOTA_BYTES: '10000'
});

const PUBLISHING_OFF = readPublishingEnv({});

function makeRequest(body: unknown, method = 'POST'): Request {
	return new Request('https://functions.stoa.test/upload-intent', {
		method,
		headers: { 'content-type': 'application/json' },
		body: method === 'POST' ? JSON.stringify(body) : undefined
	});
}

function makeDeps(overrides?: {
	userId?: string | null;
	project?: { id: string; owner_id: string; status: string } | null;
	artifacts?: Array<{ oid: string; size_bytes: number }>;
	pending?: Array<{ sha256: string; declared_size: number }>;
	blob?: { oid: string; size_bytes: number; verified: boolean } | null;
	inserted?: UploadInsertRow[];
}): UploadIntentDeps {
	const admin: UploadIntentAdmin = {
		findProject: async () => ({
			data:
				overrides && 'project' in overrides
					? (overrides.project ?? null)
					: { id: PROJECT_ID, owner_id: OWNER_ID, status: 'draft' },
			error: null
		}),
		listProjectArtifacts: async () => ({ data: overrides?.artifacts ?? [], error: null }),
		listPendingUploads: async () => ({ data: overrides?.pending ?? [], error: null }),
		findObjectBlob: async () => ({ data: overrides?.blob ?? null, error: null }),
		insertUpload: async (row) => {
			overrides?.inserted?.push(row);
			return { data: { id: UPLOAD_ID, expires_at: row.expires_at }, error: null };
		}
	};
	return {
		runtime: PUBLISHING_ON,
		requireUserId: async () => (overrides && 'userId' in overrides ? (overrides.userId ?? null) : OWNER_ID),
		createAdmin: () => admin,
		now: () => FIXED_NOW
	};
}

Deno.test('upload-intent handles OPTIONS, rejects GET, and returns 503 when disabled', async () => {
	const optionsRes = await handleUploadIntent(makeRequest(null, 'OPTIONS'), {
		...makeDeps(),
		runtime: PUBLISHING_OFF
	});
	assertEquals(optionsRes.status, 200);

	const getRes = await handleUploadIntent(makeRequest(null, 'GET'), {
		...makeDeps(),
		runtime: PUBLISHING_OFF
	});
	assertEquals(getRes.status, 405);

	const disabledRes = await handleUploadIntent(
		makeRequest({
			project_id: PROJECT_ID,
			path: 'paper.pdf',
			kind: 'manuscript',
			sha256: SHA_A,
			size_bytes: 512
		}),
		{ ...makeDeps(), runtime: PUBLISHING_OFF }
	);
	assertEquals(disabledRes.status, 503);
	assertEquals(await disabledRes.json(), { ok: false, error: 'publishing_disabled' });
});

Deno.test('upload-intent requires auth and validates path, sha256, size bounds, and client limits', async () => {
	const unauth = await handleUploadIntent(
		makeRequest({
			project_id: PROJECT_ID,
			path: 'paper.pdf',
			kind: 'manuscript',
			sha256: SHA_A,
			size_bytes: 512
		}),
		makeDeps({ userId: null })
	);
	assertEquals(unauth.status, 401);
	assertEquals(await unauth.json(), { ok: false, error: 'sign_in' });

	const traversal = await handleUploadIntent(
		makeRequest({
			project_id: PROJECT_ID,
			path: '../secret.csv',
			kind: 'dataset',
			sha256: SHA_A,
			size_bytes: 512
		}),
		makeDeps()
	);
	assertEquals(traversal.status, 400);
	assertEquals(await traversal.json(), { ok: false, error: 'invalid_payload' });

	const badSha = await handleUploadIntent(
		makeRequest({
			project_id: PROJECT_ID,
			path: 'data.csv',
			kind: 'dataset',
			sha256: 'deadbeef',
			size_bytes: 512
		}),
		makeDeps()
	);
	assertEquals(badSha.status, 400);

	const webTooLarge = await handleUploadIntent(
		makeRequest({
			project_id: PROJECT_ID,
			path: 'data.csv',
			kind: 'dataset',
			sha256: SHA_A,
			size_bytes: 4097,
			client_kind: 'web'
		}),
		makeDeps()
	);
	assertEquals(webTooLarge.status, 413);
	assertEquals(await webTooLarge.json(), { ok: false, error: 'file_too_large', max_bytes: 4096 });

	const desktopAllowed = await handleUploadIntent(
		makeRequest({
			project_id: PROJECT_ID,
			path: 'data.csv',
			kind: 'dataset',
			sha256: SHA_A,
			size_bytes: 8000,
			client_kind: 'desktop'
		}),
		makeDeps()
	);
	assertEquals(desktopAllowed.status, 200);
});

Deno.test('upload-intent checks project ownership, halted status, quota, and verified blob size mismatch', async () => {
	const baseBody = {
		project_id: PROJECT_ID,
		path: 'paper.pdf',
		kind: 'manuscript',
		sha256: SHA_B,
		size_bytes: 3000
	};

	const missing = await handleUploadIntent(makeRequest(baseBody), makeDeps({ project: null }));
	assertEquals(missing.status, 404);
	assertEquals(await missing.json(), { ok: false, error: 'project_not_found' });

	const forbidden = await handleUploadIntent(makeRequest(baseBody), makeDeps({ userId: OTHER_ID }));
	assertEquals(forbidden.status, 403);
	assertEquals(await forbidden.json(), { ok: false, error: 'forbidden' });

	const halted = await handleUploadIntent(
		makeRequest(baseBody),
		makeDeps({ project: { id: PROJECT_ID, owner_id: OWNER_ID, status: 'halted' } })
	);
	assertEquals(halted.status, 409);
	assertEquals(await halted.json(), { ok: false, error: 'project_halted' });

	const overQuota = await handleUploadIntent(
		makeRequest(baseBody),
		makeDeps({
			artifacts: [{ oid: SHA_A, size_bytes: 6000 }],
			pending: [{ sha256: 'c'.repeat(64), declared_size: 2000 }]
		})
	);
	assertEquals(overQuota.status, 413);
	assertEquals(await overQuota.json(), {
		ok: false,
		error: 'quota_exceeded',
		used_bytes: 8000,
		quota_bytes: 10000
	});

	const sizeMismatch = await handleUploadIntent(
		makeRequest(baseBody),
		makeDeps({ blob: { oid: SHA_B, size_bytes: 2999, verified: true } })
	);
	assertEquals(sizeMismatch.status, 409);
	assertEquals(await sizeMismatch.json(), { ok: false, error: 'size_mismatch' });
});

Deno.test('upload-intent skips presigned PUT when a verified blob already matches', async () => {
	const inserted: UploadInsertRow[] = [];
	const res = await handleUploadIntent(
		makeRequest({
			project_id: PROJECT_ID,
			path: 'paper.pdf',
			kind: 'manuscript',
			sha256: SHA_A.toUpperCase(),
			size_bytes: 4000,
			declared_mime: 'application/pdf'
		}),
		makeDeps({
			artifacts: [{ oid: SHA_A, size_bytes: 4000 }],
			pending: [{ sha256: SHA_B, declared_size: 4000 }],
			blob: { oid: SHA_A, size_bytes: 4000, verified: true },
			inserted
		})
	);

	assertEquals(res.status, 200);
	assertEquals(await res.json(), {
		ok: true,
		upload_id: UPLOAD_ID,
		deduped: true,
		expires_at: '2026-12-26T12:15:00.000Z'
	});
	assertEquals(inserted.length, 1);
	assertEquals(inserted[0].sha256, SHA_A);
	assertEquals(inserted[0].status, 'verifying');
	assertEquals(inserted[0].observed_size, 4000);
	assertEquals(inserted[0].declared_mime, 'application/pdf');
});

Deno.test('upload-intent records an uploading intent and returns a SigV4 presigned PUT URL for new blobs', async () => {
	const inserted: UploadInsertRow[] = [];
	const res = await handleUploadIntent(
		makeRequest({
			project_id: PROJECT_ID,
			path: 'data/measurements.csv',
			kind: 'dataset',
			sha256: SHA_B,
			size_bytes: 2048,
			declared_mime: 'text/csv'
		}),
		makeDeps({ inserted })
	);

	assertEquals(res.status, 200);
	const body = (await res.json()) as Record<string, unknown>;
	assertEquals(body.ok, true);
	assertEquals(body.upload_id, UPLOAD_ID);
	assertEquals(body.deduped, false);
	assertEquals(body.method, 'PUT');
	assertEquals(body.expires_at, '2026-12-26T12:15:00.000Z');
	assertEquals(body.required_headers, {
		'Content-Type': 'application/octet-stream',
		'Content-Disposition': 'attachment',
		'x-amz-checksum-sha256': hexToBase64(SHA_B)
	});

	const uploadUrl = new URL(String(body.upload_url));
	assertEquals(uploadUrl.origin, 'https://objects.example.test');
	assertEquals(uploadUrl.pathname, `/stoa-test-bucket/${blobStorageKey(SHA_B)}`);
	assertEquals(uploadUrl.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
	assertEquals(uploadUrl.searchParams.get('X-Amz-Expires'), '900');
	assertEquals(Boolean(uploadUrl.searchParams.get('X-Amz-Signature')), true);

	assertEquals(inserted.length, 1);
	assertEquals(inserted[0].status, 'uploading');
	assertEquals(inserted[0].observed_size, null);
});
