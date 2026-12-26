// supabase/functions/_shared/s3.ts
// Pure Web Crypto AWS Signature Version 4 (SigV4) client for S3-compatible
// object stores (Cloudflare R2, Backblaze B2, MinIO). Uses path-style URLs by
// default and binds Content-Type, Content-Disposition, Content-Length, and
// x-amz-checksum-sha256 on uploads to block inline XSS and tampered uploads.

export const EMPTY_PAYLOAD_SHA256 =
	'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export const DEFAULT_STREAM_FALLBACK_MAX_BYTES = 128 * 1024 * 1024;

export interface S3Config {
	endpoint: string;
	region: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	forcePathStyle: boolean;
	storageProfile: string;
}

export interface PresignPutOptions {
	key: string;
	sizeBytes: number;
	sha256Hex: string;
	expiresSeconds: number;
	now?: Date;
}

export interface PresignedPutResult {
	url: string;
	method: 'PUT';
	/** Headers the browser or desktop client must attach (Content-Length is sent automatically). */
	requiredHeaders: Record<string, string>;
	signedHeaders: string[];
	expiresAt: string;
}

export interface PresignGetOptions {
	key: string;
	filename: string;
	expiresSeconds: number;
	now?: Date;
	includeResponseOverrides?: boolean;
}

export interface PresignedGetResult {
	url: string;
	expiresAt: string;
}

export interface SignS3RequestOptions {
	method: string;
	key: string;
	extraHeaders?: Record<string, string>;
	payloadSha256?: string;
	now?: Date;
}

export interface SignedS3Request {
	url: string;
	headers: Record<string, string>;
	authorization: string;
	signedHeaders: string;
}

export interface HeadObjectResult {
	exists: boolean;
	sizeBytes: number | null;
	etag: string | null;
	checksumSha256Base64: string | null;
}

export interface VerifyObjectIntegrityOptions {
	key: string;
	expectedSha256Hex: string;
	expectedSizeBytes: number;
	streamFallbackMaxBytes?: number;
	fetchFn?: typeof fetch;
}

export type VerifyObjectIntegrityResult =
	| { ok: true; observedSize: number; verifiedVia: 'head_checksum' | 'stream_sha256' }
	| {
			ok: false;
			reason:
				| 'object_missing'
				| 'size_mismatch'
				| 'checksum_mismatch'
				| 'checksum_unavailable'
				| 'upstream_error';
			observedSize: number | null;
	  };

const textEncoder = new TextEncoder();

/** Strict RFC 3986 percent-encoding over UTF-8 bytes (handles surrogate pairs safely). */
export function encodeRfc3986(value: string): string {
	const bytes = textEncoder.encode(value);
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		const unreserved =
			(b >= 0x41 && b <= 0x5a) || // A-Z
			(b >= 0x61 && b <= 0x7a) || // a-z
			(b >= 0x30 && b <= 0x39) || // 0-9
			b === 0x2d || // -
			b === 0x2e || // .
			b === 0x5f || // _
			b === 0x7e; // ~
		out += unreserved ? String.fromCharCode(b) : '%' + b.toString(16).toUpperCase().padStart(2, '0');
	}
	return out;
}

/** Encode each path segment with RFC 3986 while preserving `/` separators. */
export function encodeUriPath(path: string): string {
	const normalized = path.startsWith('/') ? path : '/' + path;
	return normalized
		.split('/')
		.map((segment) => encodeRfc3986(segment))
		.join('/');
}

export function hexToBytes(hex: string): Uint8Array {
	if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
		throw new Error('invalid hex string');
	}
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

export function bytesToHex(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		out += bytes[i].toString(16).padStart(2, '0');
	}
	return out;
}

export function hexToBase64(hex: string): string {
	const bytes = hexToBytes(hex);
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary);
}

export function base64ToHex(base64: string): string | null {
	try {
		const binary = atob(base64.trim());
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return bytesToHex(bytes);
	} catch {
		return null;
	}
}

/** Basic ISO 8601 UTC timestamp (`YYYYMMDDTHHMMSSZ`) and date stamp (`YYYYMMDD`) for SigV4. */
export function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
	const pad2 = (n: number) => String(n).padStart(2, '0');
	const year = String(date.getUTCFullYear()).padStart(4, '0');
	const month = pad2(date.getUTCMonth() + 1);
	const day = pad2(date.getUTCDate());
	const hours = pad2(date.getUTCHours());
	const minutes = pad2(date.getUTCMinutes());
	const seconds = pad2(date.getUTCSeconds());
	const dateStamp = `${year}${month}${day}`;
	return { amzDate: `${dateStamp}T${hours}${minutes}${seconds}Z`, dateStamp };
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
	const input = typeof data === 'string' ? textEncoder.encode(data) : new Uint8Array(data);
	const digest = await crypto.subtle.digest('SHA-256', input);
	return bytesToHex(new Uint8Array(digest));
}

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

/** O(1)-memory FIPS 180-4 streaming SHA-256 for bounded GET fallback verification. */
export class StreamingSha256 {
	private h = new Uint32Array([
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
	]);
	private buf = new Uint8Array(64);
	private bufLen = 0;
	private totalBytes = 0;
	private w = new Uint32Array(64);

	update(chunk: Uint8Array): this {
		let offset = 0;
		this.totalBytes += chunk.byteLength;
		while (offset < chunk.byteLength) {
			const take = Math.min(64 - this.bufLen, chunk.byteLength - offset);
			this.buf.set(chunk.subarray(offset, offset + take), this.bufLen);
			this.bufLen += take;
			offset += take;
			if (this.bufLen === 64) {
				this.compress();
				this.bufLen = 0;
			}
		}
		return this;
	}

	digestHex(): string {
		const bitLen = BigInt(this.totalBytes) * 8n;
		this.buf[this.bufLen++] = 0x80;
		if (this.bufLen > 56) {
			this.buf.fill(0, this.bufLen, 64);
			this.compress();
			this.bufLen = 0;
		}
		this.buf.fill(0, this.bufLen, 56);
		const view = new DataView(this.buf.buffer);
		view.setBigUint64(56, bitLen, false);
		this.compress();
		const out = new Uint8Array(32);
		const outView = new DataView(out.buffer);
		for (let i = 0; i < 8; i++) outView.setUint32(i * 4, this.h[i], false);
		return bytesToHex(out);
	}

	private compress(): void {
		const view = new DataView(this.buf.buffer);
		const w = this.w;
		for (let i = 0; i < 16; i++) w[i] = view.getUint32(i * 4, false);
		for (let i = 16; i < 64; i++) {
			const x0 = w[i - 15];
			const s0 = ((x0 >>> 7) | (x0 << 25)) ^ ((x0 >>> 18) | (x0 << 14)) ^ (x0 >>> 3);
			const x1 = w[i - 2];
			const s1 = ((x1 >>> 17) | (x1 << 15)) ^ ((x1 >>> 19) | (x1 << 13)) ^ (x1 >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let [a, b, c, d, e, f, g, h] = this.h;
		for (let i = 0; i < 64; i++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}
		this.h[0] = (this.h[0] + a) >>> 0;
		this.h[1] = (this.h[1] + b) >>> 0;
		this.h[2] = (this.h[2] + c) >>> 0;
		this.h[3] = (this.h[3] + d) >>> 0;
		this.h[4] = (this.h[4] + e) >>> 0;
		this.h[5] = (this.h[5] + f) >>> 0;
		this.h[6] = (this.h[6] + g) >>> 0;
		this.h[7] = (this.h[7] + h) >>> 0;
	}
}

export async function hmacSha256(
	key: Uint8Array | string,
	data: string | Uint8Array
): Promise<Uint8Array> {
	const keyBytes = typeof key === 'string' ? textEncoder.encode(key) : new Uint8Array(key);
	const dataBytes = typeof data === 'string' ? textEncoder.encode(data) : new Uint8Array(data);
	const cryptoKey = await crypto.subtle.importKey(
		'raw',
		keyBytes,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const signature = await crypto.subtle.sign('HMAC', cryptoKey, dataBytes);
	return new Uint8Array(signature);
}

export async function deriveSigningKey(
	secretAccessKey: string,
	dateStamp: string,
	region: string,
	service = 's3'
): Promise<Uint8Array> {
	const kDate = await hmacSha256('AWS4' + secretAccessKey, dateStamp);
	const kRegion = await hmacSha256(kDate, region);
	const kService = await hmacSha256(kRegion, service);
	return hmacSha256(kService, 'aws4_request');
}

function isLoopbackHost(hostname: string): boolean {
	return (
		hostname === 'localhost' ||
		hostname === '127.0.0.1' ||
		hostname === '::1' ||
		hostname === '[::1]'
	);
}

export function isValidEndpointUrl(raw: string): boolean {
	try {
		const url = new URL(raw);
		if (url.username || url.password || url.search || url.hash) return false;
		if (url.protocol === 'https:') return true;
		return url.protocol === 'http:' && isLoopbackHost(url.hostname);
	} catch {
		return false;
	}
}

export interface ObjectTarget {
	origin: string;
	host: string;
	canonicalPath: string;
}

/** Build validated object URL components without double-encoding percent escapes. */
export function buildObjectTarget(config: S3Config, key: string): ObjectTarget {
	if (!isValidEndpointUrl(config.endpoint)) {
		throw new Error('S3 endpoint must be https: or loopback http: without credentials');
	}
	if (!config.bucket || /[/?#\\]/.test(config.bucket)) {
		throw new Error('invalid S3 bucket name');
	}

	const endpointUrl = new URL(config.endpoint);
	const basePath = endpointUrl.pathname.replace(/\/+$/, '');
	const cleanKey = key.replace(/^\/+/, '');
	const encodedKey = cleanKey
		.split('/')
		.map((segment) => encodeRfc3986(segment))
		.join('/');

	if (config.forcePathStyle) {
		const encodedBase = basePath ? encodeUriPath(basePath) : '';
		const canonicalPath = `${encodedBase}/${encodeRfc3986(config.bucket)}/${encodedKey}`;
		return {
			origin: endpointUrl.origin,
			host: endpointUrl.host,
			canonicalPath
		};
	}

	const virtualUrl = new URL(endpointUrl.origin);
	virtualUrl.hostname = `${config.bucket}.${endpointUrl.hostname}`;
	const encodedBase = basePath ? encodeUriPath(basePath) : '';
	const canonicalPath = `${encodedBase}/${encodedKey}`;
	return {
		origin: virtualUrl.origin,
		host: virtualUrl.host,
		canonicalPath
	};
}

/** Build a safe RFC 5987 Content-Disposition attachment header preventing header injection. */
export function contentDispositionAttachment(filename: string): string {
	const leaf = filename.split('/').pop() ?? filename;
	const cleaned = leaf.replace(/[\x00-\x1f\x7f]/g, '').trim();
	const ascii = cleaned
		.replace(/["\\;]/g, '')
		.replace(/[^\x20-\x7e]/g, '_')
		.trim();
	const fallback = ascii.length > 0 ? ascii.slice(0, 180) : 'download';
	const utf8Name = cleaned.length > 0 ? cleaned.slice(0, 220) : 'download';
	const encoded = encodeRfc3986(utf8Name);
	return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function encodeCanonicalQuery(params: Array<[string, string]>): string {
	const encoded = params.map(([k, v]): [string, string] => [encodeRfc3986(k), encodeRfc3986(v)]);
	encoded.sort((a, b) => {
		if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
		if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
		return 0;
	});
	return encoded.map(([k, v]) => `${k}=${v}`).join('&');
}

function buildCanonicalHeaders(headers: Record<string, string>): {
	canonicalHeaders: string;
	signedHeaders: string[];
	signedHeadersStr: string;
} {
	const normalized = new Map<string, string>();
	for (const [k, v] of Object.entries(headers)) {
		normalized.set(k.toLowerCase(), v.trim().replace(/\s+/g, ' '));
	}
	const signedHeaders = [...normalized.keys()].sort();
	const canonicalHeaders = signedHeaders.map((k) => `${k}:${normalized.get(k) ?? ''}\n`).join('');
	return {
		canonicalHeaders,
		signedHeaders,
		signedHeadersStr: signedHeaders.join(';')
	};
}

async function computeSignature(
	config: S3Config,
	method: string,
	canonicalPath: string,
	canonicalQuery: string,
	canonicalHeaders: string,
	signedHeadersStr: string,
	payloadHash: string,
	amzDate: string,
	dateStamp: string
): Promise<string> {
	const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
	const canonicalRequest = [
		method,
		canonicalPath,
		canonicalQuery,
		canonicalHeaders,
		signedHeadersStr,
		payloadHash
	].join('\n');
	const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join(
		'\n'
	);
	const signingKey = await deriveSigningKey(config.secretAccessKey, dateStamp, config.region, 's3');
	return bytesToHex(await hmacSha256(signingKey, stringToSign));
}

export async function presignPutObject(
	config: S3Config,
	options: PresignPutOptions
): Promise<PresignedPutResult> {
	const now = options.now ?? new Date();
	const { amzDate, dateStamp } = formatAmzDate(now);
	const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
	const target = buildObjectTarget(config, options.key);
	const checksumBase64 = hexToBase64(options.sha256Hex);

	const headersToSign: Record<string, string> = {
		'content-disposition': 'attachment',
		'content-length': String(options.sizeBytes),
		'content-type': 'application/octet-stream',
		host: target.host,
		'x-amz-checksum-sha256': checksumBase64
	};
	const { canonicalHeaders, signedHeaders, signedHeadersStr } = buildCanonicalHeaders(headersToSign);

	const queryParams: Array<[string, string]> = [
		['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
		['X-Amz-Credential', `${config.accessKeyId}/${scope}`],
		['X-Amz-Date', amzDate],
		['X-Amz-Expires', String(options.expiresSeconds)],
		['X-Amz-SignedHeaders', signedHeadersStr]
	];
	const canonicalQuery = encodeCanonicalQuery(queryParams);
	const signature = await computeSignature(
		config,
		'PUT',
		target.canonicalPath,
		canonicalQuery,
		canonicalHeaders,
		signedHeadersStr,
		'UNSIGNED-PAYLOAD',
		amzDate,
		dateStamp
	);

	const url = `${target.origin}${target.canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
	return {
		url,
		method: 'PUT',
		requiredHeaders: {
			'Content-Type': 'application/octet-stream',
			'Content-Disposition': 'attachment',
			'x-amz-checksum-sha256': checksumBase64
		},
		signedHeaders,
		expiresAt: new Date(now.getTime() + options.expiresSeconds * 1000).toISOString()
	};
}

export async function presignGetObject(
	config: S3Config,
	options: PresignGetOptions
): Promise<PresignedGetResult> {
	const now = options.now ?? new Date();
	const { amzDate, dateStamp } = formatAmzDate(now);
	const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
	const target = buildObjectTarget(config, options.key);
	const { canonicalHeaders, signedHeadersStr } = buildCanonicalHeaders({ host: target.host });

	const queryParams: Array<[string, string]> = [
		['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
		['X-Amz-Credential', `${config.accessKeyId}/${scope}`],
		['X-Amz-Date', amzDate],
		['X-Amz-Expires', String(options.expiresSeconds)],
		['X-Amz-SignedHeaders', signedHeadersStr]
	];
	if (options.includeResponseOverrides !== false) {
		queryParams.push(['response-content-type', 'application/octet-stream']);
		queryParams.push([
			'response-content-disposition',
			contentDispositionAttachment(options.filename)
		]);
	}

	const canonicalQuery = encodeCanonicalQuery(queryParams);
	const signature = await computeSignature(
		config,
		'GET',
		target.canonicalPath,
		canonicalQuery,
		canonicalHeaders,
		signedHeadersStr,
		'UNSIGNED-PAYLOAD',
		amzDate,
		dateStamp
	);

	const url = `${target.origin}${target.canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
	return {
		url,
		expiresAt: new Date(now.getTime() + options.expiresSeconds * 1000).toISOString()
	};
}

export async function signS3Request(
	config: S3Config,
	options: SignS3RequestOptions
): Promise<SignedS3Request> {
	const now = options.now ?? new Date();
	const { amzDate, dateStamp } = formatAmzDate(now);
	const method = options.method.toUpperCase();
	const payloadHash = options.payloadSha256 ?? EMPTY_PAYLOAD_SHA256;
	const target = buildObjectTarget(config, options.key);

	const headersToSign: Record<string, string> = {
		host: target.host,
		'x-amz-content-sha256': payloadHash,
		'x-amz-date': amzDate
	};
	const fetchHeaders: Record<string, string> = {
		'x-amz-content-sha256': payloadHash,
		'x-amz-date': amzDate
	};
	if (options.extraHeaders) {
		for (const [k, v] of Object.entries(options.extraHeaders)) {
			const lower = k.toLowerCase();
			headersToSign[lower] = v;
			if (lower !== 'host') fetchHeaders[lower] = v;
		}
	}

	const { canonicalHeaders, signedHeadersStr } = buildCanonicalHeaders(headersToSign);
	const signature = await computeSignature(
		config,
		method,
		target.canonicalPath,
		'',
		canonicalHeaders,
		signedHeadersStr,
		payloadHash,
		amzDate,
		dateStamp
	);

	const scope = `${dateStamp}/${config.region}/s3/aws4_request`;
	const authorization =
		`AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, ` +
		`SignedHeaders=${signedHeadersStr}, ` +
		`Signature=${signature}`;
	fetchHeaders.authorization = authorization;

	return {
		url: `${target.origin}${target.canonicalPath}`,
		headers: fetchHeaders,
		authorization,
		signedHeaders: signedHeadersStr
	};
}

export async function headObject(
	config: S3Config,
	key: string,
	fetchFn: typeof fetch = fetch
): Promise<HeadObjectResult> {
	const signed = await signS3Request(config, {
		method: 'HEAD',
		key,
		extraHeaders: { 'x-amz-checksum-mode': 'ENABLED' },
		payloadSha256: EMPTY_PAYLOAD_SHA256
	});
	const response = await fetchFn(signed.url, { method: 'HEAD', headers: signed.headers });
	if (response.status === 404) {
		return { exists: false, sizeBytes: null, etag: null, checksumSha256Base64: null };
	}
	if (!response.ok) {
		throw new Error(`object HEAD failed with status ${response.status}`);
	}

	const rawLength = response.headers.get('content-length');
	const parsedLength = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
	const rawEtag = response.headers.get('etag');
	const rawChecksum = response.headers.get('x-amz-checksum-sha256');
	return {
		exists: true,
		sizeBytes: parsedLength,
		etag: rawEtag ? rawEtag.replace(/^"|"$/g, '') : null,
		checksumSha256Base64: rawChecksum ? rawChecksum.trim() : null
	};
}

export async function verifyObjectIntegrity(
	config: S3Config,
	options: VerifyObjectIntegrityOptions
): Promise<VerifyObjectIntegrityResult> {
	const fetchFn = options.fetchFn ?? fetch;
	const maxStreamBytes = options.streamFallbackMaxBytes ?? DEFAULT_STREAM_FALLBACK_MAX_BYTES;
	const expectedHex = options.expectedSha256Hex.toLowerCase();

	let head: HeadObjectResult;
	try {
		head = await headObject(config, options.key, fetchFn);
	} catch {
		return { ok: false, reason: 'upstream_error', observedSize: null };
	}

	if (!head.exists) {
		return { ok: false, reason: 'object_missing', observedSize: null };
	}
	if (head.sizeBytes === null || head.sizeBytes !== options.expectedSizeBytes) {
		return { ok: false, reason: 'size_mismatch', observedSize: head.sizeBytes };
	}

	if (head.checksumSha256Base64) {
		const observedHex = base64ToHex(head.checksumSha256Base64);
		if (observedHex === expectedHex) {
			return { ok: true, observedSize: head.sizeBytes, verifiedVia: 'head_checksum' };
		}
		return { ok: false, reason: 'checksum_mismatch', observedSize: head.sizeBytes };
	}

	if (head.sizeBytes > maxStreamBytes) {
		return { ok: false, reason: 'checksum_unavailable', observedSize: head.sizeBytes };
	}

	const signedGet = await signS3Request(config, {
		method: 'GET',
		key: options.key,
		payloadSha256: EMPTY_PAYLOAD_SHA256
	});
	const getRes = await fetchFn(signedGet.url, { method: 'GET', headers: signedGet.headers });
	if (!getRes.ok || !getRes.body) {
		return { ok: false, reason: 'upstream_error', observedSize: head.sizeBytes };
	}

	const hasher = new StreamingSha256();
	const reader = getRes.body.getReader();
	let observed = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			observed += value.byteLength;
			if (observed > options.expectedSizeBytes) {
				await reader.cancel();
				return { ok: false, reason: 'size_mismatch', observedSize: observed };
			}
			hasher.update(value);
		}
	} catch {
		await reader.cancel().catch(() => undefined);
		return { ok: false, reason: 'upstream_error', observedSize: observed };
	}

	if (observed !== options.expectedSizeBytes) {
		return { ok: false, reason: 'size_mismatch', observedSize: observed };
	}
	const actualHex = hasher.digestHex();
	if (actualHex !== expectedHex) {
		return { ok: false, reason: 'checksum_mismatch', observedSize: observed };
	}
	return { ok: true, observedSize: observed, verifiedVia: 'stream_sha256' };
}
