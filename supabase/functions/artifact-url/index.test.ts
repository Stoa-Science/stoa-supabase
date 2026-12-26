// supabase/functions/artifact-url/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { blobStorageKey, readPublishingEnv } from '../_shared/publishing.ts';
import {
	handleArtifactUrl,
	type ArtifactLookupRow,
	type ArtifactUrlAdmin,
	type ArtifactUrlDeps
} from './handler.ts';

const ARTIFACT_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ID = '44444444-4444-4444-8444-444444444444';
const MOD_ID = '55555555-5555-4555-8555-555555555555';
const OID = 'a'.repeat(64);
const FIXED_NOW = new Date('2026-12-26T12:00:00.000Z');

const PUBLISHING_ON = readPublishingEnv({
	STOA_PUBLISHING_ENABLED: 'true',
	STOA_OBJECT_STORE_ENDPOINT: 'https://objects.example.test',
	STOA_OBJECT_STORE_REGION: 'auto',
	STOA_OBJECT_STORE_BUCKET: 'stoa-test-bucket',
	STOA_OBJECT_STORE_ACCESS_KEY_ID: 'test-access-key',
	STOA_OBJECT_STORE_SECRET_ACCESS_KEY: 'test-secret-key',
	STOA_PRESIGN_TTL_SECONDS: '120'
});

const PUBLISHING_OFF = readPublishingEnv({});

const LIVE_ARTIFACT: ArtifactLookupRow = {
	id: ARTIFACT_ID,
	project_id: PROJECT_ID,
	path: 'results/table 1.csv',
	oid: OID,
	size_bytes: 2048,
	takedown_state: 'live',
	takedown_notice: null
};

function makeRequest(body: unknown, method = 'POST'): Request {
	return new Request('https://functions.stoa.test/artifact-url', {
		method,
		headers: { 'content-type': 'application/json' },
		body: method === 'POST' ? JSON.stringify(body) : undefined
	});
}

function makeDeps(overrides?: {
	userId?: string | null;
	artifact?: ArtifactLookupRow | null;
	projectStatus?: string;
	role?: string | null;
	blob?: { storage_key: string; verified: boolean } | null;
}): ArtifactUrlDeps {
	const admin: ArtifactUrlAdmin = {
		findProject: async () => ({
			data: {
				id: PROJECT_ID,
				owner_id: OWNER_ID,
				status: overrides?.projectStatus ?? 'active'
			},
			error: null
		}),
		findUserRole: async () => ({
			data: { role: overrides?.role ?? 'researcher' },
			error: null
		}),
		findBlob: async () => ({
			data:
				overrides && 'blob' in overrides
					? (overrides.blob ?? null)
					: { storage_key: blobStorageKey(OID), verified: true },
			error: null
		})
	};
	return {
		runtime: PUBLISHING_ON,
		resolveCaller: async () => ({
			userId: overrides?.userId ?? null,
			findArtifact: async () => ({
				data: overrides && 'artifact' in overrides ? (overrides.artifact ?? null) : LIVE_ARTIFACT,
				error: null
			})
		}),
		createAdmin: () => admin,
		now: () => FIXED_NOW
	};
}

Deno.test('artifact-url handles OPTIONS, rejects GET, and returns 503 when publishing is disabled', async () => {
	const optionsRes = await handleArtifactUrl(makeRequest(null, 'OPTIONS'), {
		...makeDeps(),
		runtime: PUBLISHING_OFF
	});
	assertEquals(optionsRes.status, 200);

	const getRes = await handleArtifactUrl(makeRequest(null, 'GET'), {
		...makeDeps(),
		runtime: PUBLISHING_OFF
	});
	assertEquals(getRes.status, 405);

	const disabledRes = await handleArtifactUrl(makeRequest({ artifact_id: ARTIFACT_ID }), {
		...makeDeps(),
		runtime: PUBLISHING_OFF
	});
	assertEquals(disabledRes.status, 503);
	assertEquals(await disabledRes.json(), { ok: false, error: 'publishing_disabled' });
});

Deno.test('artifact-url validates artifact_id and handles missing artifacts or unverified blobs', async () => {
	const badPayload = await handleArtifactUrl(
		makeRequest({ artifact_id: 'not-a-uuid' }),
		makeDeps()
	);
	assertEquals(badPayload.status, 400);
	assertEquals(await badPayload.json(), { ok: false, error: 'invalid_payload' });

	const missingArtifact = await handleArtifactUrl(
		makeRequest({ artifact_id: ARTIFACT_ID }),
		makeDeps({ artifact: null })
	);
	assertEquals(missingArtifact.status, 404);
	assertEquals(await missingArtifact.json(), { ok: false, error: 'artifact_not_found' });

	const unverifiedBlob = await handleArtifactUrl(
		makeRequest({ artifact_id: ARTIFACT_ID }),
		makeDeps({ blob: { storage_key: blobStorageKey(OID), verified: false } })
	);
	assertEquals(unverifiedBlob.status, 404);
	assertEquals(await unverifiedBlob.json(), { ok: false, error: 'blob_unavailable' });
});

Deno.test('artifact-url enforces halted, draft, and takedown rules', async () => {
	const haltedAnon = await handleArtifactUrl(
		makeRequest({ artifact_id: ARTIFACT_ID }),
		makeDeps({ projectStatus: 'halted', userId: null })
	);
	assertEquals(haltedAnon.status, 451);
	assertEquals(await haltedAnon.json(), { ok: false, error: 'project_halted' });

	const haltedMod = await handleArtifactUrl(
		makeRequest({ artifact_id: ARTIFACT_ID }),
		makeDeps({ projectStatus: 'halted', userId: MOD_ID, role: 'moderator' })
	);
	assertEquals(haltedMod.status, 200);

	const draftOther = await handleArtifactUrl(
		makeRequest({ artifact_id: ARTIFACT_ID }),
		makeDeps({ projectStatus: 'draft', userId: OTHER_ID, role: 'donor' })
	);
	assertEquals(draftOther.status, 404);
	assertEquals(await draftOther.json(), { ok: false, error: 'artifact_not_found' });

	const draftOwner = await handleArtifactUrl(
		makeRequest({ artifact_id: ARTIFACT_ID }),
		makeDeps({ projectStatus: 'draft', userId: OWNER_ID, role: 'researcher' })
	);
	assertEquals(draftOwner.status, 200);

	const takenDown = await handleArtifactUrl(
		makeRequest({ artifact_id: ARTIFACT_ID }),
		makeDeps({
			artifact: {
				...LIVE_ARTIFACT,
				takedown_state: 'taken_down',
				takedown_notice: 'Removed after review.'
			}
		})
	);
	assertEquals(takenDown.status, 451);
	assertEquals(await takenDown.json(), {
		ok: false,
		error: 'artifact_unavailable',
		takedown_state: 'taken_down',
		takedown_notice: 'Removed after review.'
	});
});

Deno.test('artifact-url returns a SigV4 presigned GET URL with attachment headers for live and restored artifacts', async () => {
	const res = await handleArtifactUrl(
		makeRequest({ artifact_id: ARTIFACT_ID }),
		makeDeps({
			artifact: { ...LIVE_ARTIFACT, takedown_state: 'restored' }
		})
	);
	assertEquals(res.status, 200);
	const body = (await res.json()) as Record<string, unknown>;
	assertEquals(body.ok, true);
	assertEquals(body.filename, 'table 1.csv');
	assertEquals(body.size_bytes, 2048);
	assertEquals(body.sha256, OID);
	assertEquals(body.expires_at, '2026-12-26T12:02:00.000Z');

	const signedUrl = new URL(String(body.url));
	assertEquals(signedUrl.origin, 'https://objects.example.test');
	assertEquals(signedUrl.pathname, `/stoa-test-bucket/${blobStorageKey(OID)}`);
	assertEquals(signedUrl.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
	assertEquals(signedUrl.searchParams.get('X-Amz-Expires'), '120');
	assertEquals(signedUrl.searchParams.get('response-content-type'), 'application/octet-stream');
	assertEquals(
		signedUrl.searchParams.get('response-content-disposition')?.startsWith('attachment; filename="table 1.csv"'),
		true
	);
	assertEquals(Boolean(signedUrl.searchParams.get('X-Amz-Signature')), true);
});
