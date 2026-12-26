// supabase/functions/_shared/publishing.test.ts
// Unit tests for quiet-when-unset publishing env parsing, path traversal
// sanitization, blob key layout, MIME filtering, and deterministic web revisions.

import {
	basenameFromPath,
	blobStorageKey,
	computeWebRevisionHash,
	DEFAULT_DESKTOP_UPLOAD_MAX_BYTES,
	DEFAULT_PROJECT_QUOTA_BYTES,
	DEFAULT_WEB_UPLOAD_MAX_BYTES,
	readPublishingEnv,
	sanitizeArtifactPath,
	sanitizeDeclaredMime
} from './publishing.ts';

function assertEquals<T>(actual: T, expected: T, message?: string): void {
	if (actual !== expected) {
		throw new Error(
			`${message ?? 'assertion failed'}\n  actual:   ${String(actual)}\n  expected: ${String(expected)}`
		);
	}
}

function assert(condition: unknown, message: string): void {
	if (!condition) throw new Error(message);
}

Deno.test('readPublishingEnv stays quiet when unset or partially configured', () => {
	const empty = readPublishingEnv({});
	assertEquals(empty.status.enabled, false);
	assertEquals(empty.status.moderation_enabled, false);
	assertEquals(empty.status.web_upload_max_bytes, DEFAULT_WEB_UPLOAD_MAX_BYTES);
	assertEquals(empty.status.desktop_upload_max_bytes, DEFAULT_DESKTOP_UPLOAD_MAX_BYTES);
	assertEquals(empty.status.project_quota_bytes, DEFAULT_PROJECT_QUOTA_BYTES);
	assertEquals(empty.s3, null);

	// Switch on without full S3 credentials must stay disabled
	const partial = readPublishingEnv({
		STOA_PUBLISHING_ENABLED: 'true',
		STOA_OBJECT_STORE_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
		STOA_OBJECT_STORE_BUCKET: 'stoa-objects-test'
	});
	assertEquals(partial.status.enabled, false);
	assertEquals(partial.s3, null);

	// Insecure remote HTTP endpoint must stay disabled
	const insecure = readPublishingEnv({
		STOA_PUBLISHING_ENABLED: 'true',
		STOA_OBJECT_STORE_ENDPOINT: 'http://storage.example.com',
		STOA_OBJECT_STORE_BUCKET: 'stoa-objects-test',
		STOA_OBJECT_STORE_ACCESS_KEY_ID: 'key',
		STOA_OBJECT_STORE_SECRET_ACCESS_KEY: 'secret'
	});
	assertEquals(insecure.status.enabled, false);
	assertEquals(insecure.s3, null);
});

Deno.test('readPublishingEnv enables R2/B2 configs and never leaks S3 fields into status', () => {
	const r2 = readPublishingEnv({
		STOA_PUBLISHING_ENABLED: 'true',
		STOA_MODERATION_ENABLED: 'true',
		STOA_OBJECT_STORE_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
		STOA_OBJECT_STORE_BUCKET: 'stoa-objects-test',
		STOA_OBJECT_STORE_ACCESS_KEY_ID: 'my-access-key',
		STOA_OBJECT_STORE_SECRET_ACCESS_KEY: 'my-secret-key',
		STOA_PRESIGN_TTL_SECONDS: '180',
		STOA_WEB_UPLOAD_MAX_BYTES: '52428800'
	});
	assertEquals(r2.status.enabled, true);
	assertEquals(r2.status.moderation_enabled, true);
	assertEquals(r2.status.web_upload_max_bytes, 52428800);
	assertEquals(r2.presignTtlSeconds, 180);
	assertEquals(r2.s3?.region, 'auto');
	assertEquals(r2.s3?.forcePathStyle, true);
	assertEquals(r2.s3?.storageProfile, 'default');

	const serializedStatus = JSON.stringify(r2.status);
	assert(!serializedStatus.includes('my-access-key'), 'status must not leak access key');
	assert(!serializedStatus.includes('my-secret-key'), 'status must not leak secret key');
	assert(!serializedStatus.includes('stoa-objects-test'), 'status must not leak bucket name');
	assert(!serializedStatus.includes('cloudflarestorage'), 'status must not leak endpoint');

	const b2 = readPublishingEnv({
		STOA_PUBLISHING_ENABLED: 'true',
		STOA_OBJECT_STORE_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
		STOA_OBJECT_STORE_REGION: 'us-west-004',
		STOA_OBJECT_STORE_BUCKET: 'stoa-archive',
		STOA_OBJECT_STORE_ACCESS_KEY_ID: 'b2-key',
		STOA_OBJECT_STORE_SECRET_ACCESS_KEY: 'b2-secret',
		STOA_OBJECT_STORE_PROFILE: 'b2-archive'
	});
	assertEquals(b2.status.enabled, true);
	assertEquals(b2.s3?.region, 'us-west-004');
	assertEquals(b2.s3?.storageProfile, 'b2-archive');
});

Deno.test('sanitizeArtifactPath blocks traversal and control chars while allowing double dots in filenames', () => {
	assertEquals(sanitizeArtifactPath('manuscript/paper.md'), 'manuscript/paper.md');
	assertEquals(sanitizeArtifactPath('data/assay..v2.csv'), 'data/assay..v2.csv');
	assertEquals(sanitizeArtifactPath('../secret.txt'), null);
	assertEquals(sanitizeArtifactPath('data/../secret.txt'), null);
	assertEquals(sanitizeArtifactPath('data/./file.csv'), null);
	assertEquals(sanitizeArtifactPath('/etc/passwd'), null);
	assertEquals(sanitizeArtifactPath('dir/'), null);
	assertEquals(sanitizeArtifactPath('dir//file.csv'), null);
	assertEquals(sanitizeArtifactPath('dir\\file.csv'), null);
	assertEquals(sanitizeArtifactPath('bad\u0000name.csv'), null);
	assertEquals(sanitizeArtifactPath('   '), null);
	assertEquals(basenameFromPath('data/sub/measurements.csv'), 'measurements.csv');
});

Deno.test('blobStorageKey formats provider-agnostic sharded keys', () => {
	const oid = 'a1b2c3d4' + '0'.repeat(56);
	assertEquals(blobStorageKey(oid), `blobs/sha256/a1/b2/${oid}`);
});

Deno.test('sanitizeDeclaredMime accepts simple media types and drops injection attempts', () => {
	assertEquals(sanitizeDeclaredMime('text/markdown'), 'text/markdown');
	assertEquals(sanitizeDeclaredMime('Application/PDF'), 'application/pdf');
	assertEquals(sanitizeDeclaredMime('text/html; charset=utf-8'), null);
	assertEquals(sanitizeDeclaredMime('bad\r\nheader'), null);
});

Deno.test('computeWebRevisionHash returns a deterministic 40-char lowercase hex revision', async () => {
	const oid = 'f'.repeat(64);
	const h1 = await computeWebRevisionHash('proj-1', 'up-1', oid, 'manuscript.md');
	const h2 = await computeWebRevisionHash('proj-1', 'up-1', oid, 'manuscript.md');
	const h3 = await computeWebRevisionHash('proj-1', 'up-2', oid, 'manuscript.md');
	assertEquals(h1, h2);
	assert(h1 !== h3, 'different upload ids must produce distinct revision hashes');
	assert(/^[0-9a-f]{40}$/.test(h1), `expected 40-char hex hash, got ${h1}`);
});
