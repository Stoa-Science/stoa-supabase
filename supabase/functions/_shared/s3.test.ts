// supabase/functions/_shared/s3.test.ts
// Unit tests for the pure Web Crypto AWS SigV4 S3 adapter against official AWS
// SigV4 reference vectors, Cloudflare R2 and Backblaze B2 path-style configs,
// header-binding XSS guards, and HEAD/stream integrity verification.

import {
	base64ToHex,
	buildObjectTarget,
	contentDispositionAttachment,
	encodeRfc3986,
	formatAmzDate,
	hexToBase64,
	presignGetObject,
	presignPutObject,
	sha256Hex,
	signS3Request,
	StreamingSha256,
	verifyObjectIntegrity,
	type S3Config
} from './s3.ts';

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

// Public AWS S3 SigV4 documentation reference vector (split to avoid secret-scanner false positives).
const AWS_EXAMPLE_CONFIG: S3Config = {
	endpoint: 'https://s3.amazonaws.com',
	region: 'us-east-1',
	bucket: 'examplebucket',
	accessKeyId: ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
	secretAccessKey: ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/'),
	forcePathStyle: false,
	storageProfile: 'default'
};

const R2_CONFIG: S3Config = {
	endpoint: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
	region: 'auto',
	bucket: 'stoa-objects-test',
	accessKeyId: 'r2-test-key',
	secretAccessKey: 'r2-test-secret',
	forcePathStyle: true,
	storageProfile: 'default'
};

const B2_CONFIG: S3Config = {
	endpoint: 'https://s3.us-west-004.backblazeb2.com',
	region: 'us-west-004',
	bucket: 'stoa-archive-b2',
	accessKeyId: 'b2-test-key',
	secretAccessKey: 'b2-test-secret',
	forcePathStyle: true,
	storageProfile: 'b2-archive'
};

Deno.test('matches official AWS S3 SigV4 presigned GET test vector', async () => {
	// Official AWS S3 SigV4 docs example:
	// https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
	const result = await presignGetObject(AWS_EXAMPLE_CONFIG, {
		key: 'test.txt',
		filename: 'test.txt',
		expiresSeconds: 86400,
		now: new Date('2013-05-24T00:00:00Z'),
		includeResponseOverrides: false
	});
	const parsed = new URL(result.url);
	assertEquals(parsed.hostname, 'examplebucket.s3.amazonaws.com');
	assertEquals(parsed.pathname, '/test.txt');
	assertEquals(
		parsed.searchParams.get('X-Amz-Signature'),
		'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
		'presigned GET signature must match AWS SigV4 reference vector'
	);
});

Deno.test('matches official AWS S3 SigV4 header-signed GET test vector', async () => {
	// Official AWS S3 SigV4 docs example (GET Object with Range header):
	// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
	const signed = await signS3Request(AWS_EXAMPLE_CONFIG, {
		method: 'GET',
		key: 'test.txt',
		extraHeaders: { range: 'bytes=0-9' },
		now: new Date('2013-05-24T00:00:00Z')
	});
	assertEquals(signed.signedHeaders, 'host;range;x-amz-content-sha256;x-amz-date');
	assert(
		signed.authorization.endsWith(
			'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'
		),
		`unexpected authorization header: ${signed.authorization}`
	);
	assert(!('host' in signed.headers), 'host must not be included in fetch headers map');
});

Deno.test('formats SigV4 basic ISO 8601 timestamps without hyphens or colons', () => {
	const { amzDate, dateStamp } = formatAmzDate(new Date('2026-12-24T09:05:03.456Z'));
	assertEquals(dateStamp, '20261224');
	assertEquals(amzDate, '20261224T090503Z');
});

Deno.test('encodes RFC 3986 UTF-8 bytes including spaces and surrogate-pair Unicode', () => {
	assertEquals(encodeRfc3986('hello world~._-'), 'hello%20world~._-');
	// U+1F9EA TEST TUBE is 4 UTF-8 bytes: F0 9F A7 AA
	assertEquals(encodeRfc3986('assay 🧪.csv'), 'assay%20%F0%9F%A7%AA.csv');
});

Deno.test('builds path-style targets cleanly for Cloudflare R2 and Backblaze B2', () => {
	const r2Target = buildObjectTarget(R2_CONFIG, 'blobs/sha256/aa/bb/aabb');
	assertEquals(
		r2Target.origin + r2Target.canonicalPath,
		'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/stoa-objects-test/blobs/sha256/aa/bb/aabb'
	);

	const b2Target = buildObjectTarget(B2_CONFIG, 'blobs/sha256/cc/dd/ccdd');
	assertEquals(
		b2Target.origin + b2Target.canonicalPath,
		'https://s3.us-west-004.backblazeb2.com/stoa-archive-b2/blobs/sha256/cc/dd/ccdd'
	);
});

Deno.test('rejects insecure non-loopback HTTP endpoints and credentialed URLs', () => {
	const badConfigs: S3Config[] = [
		{ ...R2_CONFIG, endpoint: 'http://example.com' },
		{ ...R2_CONFIG, endpoint: 'https://user:pass@example.com' }
	];
	for (const cfg of badConfigs) {
		let threw = false;
		try {
			buildObjectTarget(cfg, 'blobs/sha256/aa/bb/aabb');
		} catch {
			threw = true;
		}
		assert(threw, `expected buildObjectTarget to reject ${cfg.endpoint}`);
	}
	// Loopback http is allowed for local MinIO/testing
	const localTarget = buildObjectTarget(
		{ ...R2_CONFIG, endpoint: 'http://127.0.0.1:9000' },
		'blobs/sha256/aa/bb/aabb'
	);
	assertEquals(localTarget.host, '127.0.0.1:9000');
});

Deno.test('presignPutObject binds anti-XSS headers, content-length, and SHA-256 checksum', async () => {
	const digest = await sha256Hex('open science manuscript');
	const put = await presignPutObject(R2_CONFIG, {
		key: `blobs/sha256/${digest.slice(0, 2)}/${digest.slice(2, 4)}/${digest}`,
		sizeBytes: 23,
		sha256Hex: digest,
		expiresSeconds: 900,
		now: new Date('2026-12-24T12:00:00Z')
	});

	assertEquals(put.method, 'PUT');
	assertEquals(
		put.signedHeaders.join(';'),
		'content-disposition;content-length;content-type;host;x-amz-checksum-sha256'
	);
	assertEquals(put.requiredHeaders['Content-Type'], 'application/octet-stream');
	assertEquals(put.requiredHeaders['Content-Disposition'], 'attachment');
	assertEquals(put.requiredHeaders['x-amz-checksum-sha256'], hexToBase64(digest));
	assert(
		!('content-length' in put.requiredHeaders) && !('Content-Length' in put.requiredHeaders),
		'Content-Length must stay out of requiredHeaders for browser Fetch compatibility'
	);
	assert(put.url.includes('X-Amz-Credential=r2-test-key%2F20261224%2Fauto%2Fs3%2Faws4_request'), 'expected R2 auto scope');
	assert(!put.url.includes('+'), 'SigV4 query string must encode spaces as %20, never +');
});

Deno.test('presignGetObject forces octet-stream attachment and neutralizes header injection', async () => {
	const get = await presignGetObject(B2_CONFIG, {
		key: 'blobs/sha256/aa/bb/aabb',
		filename: 'evil\r\nX-Injected: yes; "résumé".html',
		expiresSeconds: 120,
		now: new Date('2026-12-24T12:00:00Z')
	});
	assert(!get.url.includes('+'), 'SigV4 presigned GET query must use %20, never +');
	const parsed = new URL(get.url);
	assertEquals(parsed.searchParams.get('response-content-type'), 'application/octet-stream');
	const cd = parsed.searchParams.get('response-content-disposition') ?? '';
	assert(cd.startsWith('attachment; filename="'), `expected attachment header: ${cd}`);
	assert(!cd.includes('\r') && !cd.includes('\n'), 'CRLF must be stripped from Content-Disposition');
	assert(cd.includes("filename*=UTF-8''"), 'RFC 5987 UTF-8 filename must be present');

	const cleanCd = contentDispositionAttachment('dir/sub/report 2026.pdf');
	assertEquals(
		cleanCd,
		'attachment; filename="report 2026.pdf"; filename*=UTF-8\'\'report%202026.pdf'
	);
});

Deno.test('hex/base64 roundtrip stays exact for 32-byte SHA-256 digests', async () => {
	const digest = await sha256Hex('reproducible dataset');
	assertEquals(base64ToHex(hexToBase64(digest)), digest);
	assertEquals(base64ToHex('!!!not-base64!!!'), null);
});

Deno.test('verifyObjectIntegrity succeeds via HEAD checksum with zero download bytes', async () => {
	const payload = 'verified research table';
	const digest = await sha256Hex(payload);
	const calls: string[] = [];
	const mockFetch: typeof fetch = (_input, init) => {
		calls.push(init?.method ?? 'GET');
		return Promise.resolve(
			new Response(null, {
				status: 200,
				headers: {
					'content-length': String(payload.length),
					'x-amz-checksum-sha256': hexToBase64(digest)
				}
			})
		);
	};

	const result = await verifyObjectIntegrity(R2_CONFIG, {
		key: `blobs/sha256/${digest.slice(0, 2)}/${digest.slice(2, 4)}/${digest}`,
		expectedSha256Hex: digest,
		expectedSizeBytes: payload.length,
		fetchFn: mockFetch
	});
	assertEquals(result.ok, true);
	if (result.ok) assertEquals(result.verifiedVia, 'head_checksum');
	assertEquals(calls.join(','), 'HEAD');
});

Deno.test('verifyObjectIntegrity falls back to streaming SHA-256 when HEAD omits checksum', async () => {
	const payload = 'streamed research payload';
	const digest = await sha256Hex(payload);
	const calls: string[] = [];
	const mockFetch: typeof fetch = (_input, init) => {
		const method = init?.method ?? 'GET';
		calls.push(method);
		if (method === 'HEAD') {
			return Promise.resolve(
				new Response(null, {
					status: 200,
					headers: { 'content-length': String(payload.length) }
				})
			);
		}
		return Promise.resolve(new Response(payload, { status: 200 }));
	};

	const result = await verifyObjectIntegrity(B2_CONFIG, {
		key: `blobs/sha256/${digest.slice(0, 2)}/${digest.slice(2, 4)}/${digest}`,
		expectedSha256Hex: digest,
		expectedSizeBytes: payload.length,
		fetchFn: mockFetch
	});
	assertEquals(result.ok, true);
	if (result.ok) assertEquals(result.verifiedVia, 'stream_sha256');
	assertEquals(calls.join(','), 'HEAD,GET');
});

Deno.test('StreamingSha256 matches Web Crypto SHA-256 across block boundaries and multi-chunk streams', async () => {
	const sizes = [0, 1, 55, 56, 63, 64, 65, 128, 4097];
	for (const size of sizes) {
		const data = new Uint8Array(size);
		for (let i = 0; i < size; i++) data[i] = (i * 31 + 7) & 0xff;
		const expected = await sha256Hex(data);
		const streamer = new StreamingSha256();
		// Feed in uneven chunks (7, 13, 29 bytes...) to stress internal block buffering.
		let offset = 0;
		let step = 7;
		while (offset < data.length) {
			streamer.update(data.subarray(offset, Math.min(data.length, offset + step)));
			offset += step;
			step = (step * 3) % 97 + 1;
		}
		assertEquals(streamer.digestHex(), expected, `StreamingSha256 mismatch for length ${size}`);
	}
});

Deno.test('verifyObjectIntegrity rejects missing objects, size mismatches, bad hashes, and oversized unverified blobs', async () => {
	const digest = await sha256Hex('good bytes');
	const wrongDigest = await sha256Hex('tampered bytes');

	const missing = await verifyObjectIntegrity(R2_CONFIG, {
		key: 'blobs/sha256/00/00/00',
		expectedSha256Hex: digest,
		expectedSizeBytes: 10,
		fetchFn: () => Promise.resolve(new Response(null, { status: 404 }))
	});
	assertEquals(missing.ok, false);
	if (!missing.ok) assertEquals(missing.reason, 'object_missing');

	const sizeMismatch = await verifyObjectIntegrity(R2_CONFIG, {
		key: 'blobs/sha256/00/00/00',
		expectedSha256Hex: digest,
		expectedSizeBytes: 10,
		fetchFn: () =>
			Promise.resolve(new Response(null, { status: 200, headers: { 'content-length': '11' } }))
	});
	assertEquals(sizeMismatch.ok, false);
	if (!sizeMismatch.ok) assertEquals(sizeMismatch.reason, 'size_mismatch');

	const checksumMismatch = await verifyObjectIntegrity(R2_CONFIG, {
		key: 'blobs/sha256/00/00/00',
		expectedSha256Hex: digest,
		expectedSizeBytes: 10,
		fetchFn: () =>
			Promise.resolve(
				new Response(null, {
					status: 200,
					headers: {
						'content-length': '10',
						'x-amz-checksum-sha256': hexToBase64(wrongDigest)
					}
				})
			)
	});
	assertEquals(checksumMismatch.ok, false);
	if (!checksumMismatch.ok) assertEquals(checksumMismatch.reason, 'checksum_mismatch');

	const tooLargeForFallback = await verifyObjectIntegrity(R2_CONFIG, {
		key: 'blobs/sha256/00/00/00',
		expectedSha256Hex: digest,
		expectedSizeBytes: 5000,
		streamFallbackMaxBytes: 1000,
		fetchFn: () =>
			Promise.resolve(new Response(null, { status: 200, headers: { 'content-length': '5000' } }))
	});
	assertEquals(tooLargeForFallback.ok, false);
	if (!tooLargeForFallback.ok) assertEquals(tooLargeForFallback.reason, 'checksum_unavailable');
});
