// supabase/functions/_shared/publishing.ts
// Server-only environment contract, capability status, artifact path and MIME
// validation, and deterministic web revision hashing for publishing and
// moderation Edge Functions.

import type {
	ArtifactKind,
	ModerationActionKind,
	ProjectLicense,
	PublishingStatus,
	ReportCategory
} from './vendor/types/index.ts';
import { envValue } from './http.ts';
import { isValidEndpointUrl, sha256Hex, type S3Config } from './s3.ts';

export const DEFAULT_PRESIGN_TTL_SECONDS = 120;
export const DEFAULT_UPLOAD_INTENT_TTL_SECONDS = 900;
export const DEFAULT_WEB_UPLOAD_MAX_BYTES = 104_857_600; // 100 MiB
export const DEFAULT_DESKTOP_UPLOAD_MAX_BYTES = 5_368_709_120; // 5 GiB
export const DEFAULT_PROJECT_QUOTA_BYTES = 1_073_741_824; // 1 GiB

export const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
export const COMMIT_HASH_REGEX = /^[0-9a-f]{40,64}$/;
export const LANGUAGE_CODE_REGEX = /^[a-z]{2}$/;
const MIME_REGEX = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

export interface PublishingRuntime {
	status: PublishingStatus;
	s3: S3Config | null;
	presignTtlSeconds: number;
	uploadIntentTtlSeconds: number;
}

function cleanEnv(
	env: Record<string, string | null | undefined>,
	key: string
): string | null {
	const raw = env[key];
	if (!raw) return null;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function parsePositiveInt(
	env: Record<string, string | null | undefined>,
	key: string,
	fallback: number,
	min: number,
	max: number
): number {
	const raw = cleanEnv(env, key);
	if (!raw || !/^\d+$/.test(raw)) return fallback;
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return fallback;
	return parsed;
}

/** Pure parser for publishing and moderation env vars. Never leaks S3 secrets into `status`. */
export function readPublishingEnv(
	env: Record<string, string | null | undefined>
): PublishingRuntime {
	const presignTtlSeconds = parsePositiveInt(
		env,
		'STOA_PRESIGN_TTL_SECONDS',
		DEFAULT_PRESIGN_TTL_SECONDS,
		30,
		900
	);
	const uploadIntentTtlSeconds = parsePositiveInt(
		env,
		'STOA_UPLOAD_INTENT_TTL_SECONDS',
		DEFAULT_UPLOAD_INTENT_TTL_SECONDS,
		60,
		3600
	);
	const webUploadMaxBytes = parsePositiveInt(
		env,
		'STOA_WEB_UPLOAD_MAX_BYTES',
		DEFAULT_WEB_UPLOAD_MAX_BYTES,
		1024,
		5_368_709_120
	);
	const desktopUploadMaxBytes = parsePositiveInt(
		env,
		'STOA_DESKTOP_UPLOAD_MAX_BYTES',
		DEFAULT_DESKTOP_UPLOAD_MAX_BYTES,
		1024,
		53_687_091_200
	);
	const projectQuotaBytes = parsePositiveInt(
		env,
		'STOA_PROJECT_QUOTA_BYTES',
		DEFAULT_PROJECT_QUOTA_BYTES,
		1024,
		1_099_511_627_776
	);

	const moderationEnabled = cleanEnv(env, 'STOA_MODERATION_ENABLED') === 'true';
	const switchOn = cleanEnv(env, 'STOA_PUBLISHING_ENABLED') === 'true';
	const endpoint = cleanEnv(env, 'STOA_OBJECT_STORE_ENDPOINT');
	const region = cleanEnv(env, 'STOA_OBJECT_STORE_REGION') ?? 'auto';
	const bucket = cleanEnv(env, 'STOA_OBJECT_STORE_BUCKET');
	const accessKeyId = cleanEnv(env, 'STOA_OBJECT_STORE_ACCESS_KEY_ID');
	const secretAccessKey = cleanEnv(env, 'STOA_OBJECT_STORE_SECRET_ACCESS_KEY');
	const forcePathStyle = cleanEnv(env, 'STOA_OBJECT_STORE_FORCE_PATH_STYLE') !== 'false';
	const storageProfile = cleanEnv(env, 'STOA_OBJECT_STORE_PROFILE') ?? 'default';

	let s3: S3Config | null = null;
	if (
		switchOn &&
		endpoint &&
		bucket &&
		accessKeyId &&
		secretAccessKey &&
		isValidEndpointUrl(endpoint) &&
		!/[/?#\\]/.test(bucket)
	) {
		s3 = {
			endpoint,
			region,
			bucket,
			accessKeyId,
			secretAccessKey,
			forcePathStyle,
			storageProfile
		};
	}

	return {
		status: {
			enabled: s3 !== null,
			moderation_enabled: moderationEnabled,
			web_upload_max_bytes: webUploadMaxBytes,
			desktop_upload_max_bytes: desktopUploadMaxBytes,
			project_quota_bytes: projectQuotaBytes
		},
		s3,
		presignTtlSeconds,
		uploadIntentTtlSeconds
	};
}

export function readPublishingRuntime(): PublishingRuntime {
	return readPublishingEnv({
		STOA_PUBLISHING_ENABLED: envValue('STOA_PUBLISHING_ENABLED'),
		STOA_OBJECT_STORE_ENDPOINT: envValue('STOA_OBJECT_STORE_ENDPOINT'),
		STOA_OBJECT_STORE_REGION: envValue('STOA_OBJECT_STORE_REGION'),
		STOA_OBJECT_STORE_BUCKET: envValue('STOA_OBJECT_STORE_BUCKET'),
		STOA_OBJECT_STORE_ACCESS_KEY_ID: envValue('STOA_OBJECT_STORE_ACCESS_KEY_ID'),
		STOA_OBJECT_STORE_SECRET_ACCESS_KEY: envValue('STOA_OBJECT_STORE_SECRET_ACCESS_KEY'),
		STOA_OBJECT_STORE_FORCE_PATH_STYLE: envValue('STOA_OBJECT_STORE_FORCE_PATH_STYLE'),
		STOA_OBJECT_STORE_PROFILE: envValue('STOA_OBJECT_STORE_PROFILE'),
		STOA_PRESIGN_TTL_SECONDS: envValue('STOA_PRESIGN_TTL_SECONDS'),
		STOA_UPLOAD_INTENT_TTL_SECONDS: envValue('STOA_UPLOAD_INTENT_TTL_SECONDS'),
		STOA_WEB_UPLOAD_MAX_BYTES: envValue('STOA_WEB_UPLOAD_MAX_BYTES'),
		STOA_DESKTOP_UPLOAD_MAX_BYTES: envValue('STOA_DESKTOP_UPLOAD_MAX_BYTES'),
		STOA_PROJECT_QUOTA_BYTES: envValue('STOA_PROJECT_QUOTA_BYTES'),
		STOA_MODERATION_ENABLED: envValue('STOA_MODERATION_ENABLED')
	});
}

export function isSha256Hex(value: unknown): value is string {
	return typeof value === 'string' && SHA256_HEX_REGEX.test(value);
}

export function isCommitHash(value: unknown): value is string {
	return typeof value === 'string' && COMMIT_HASH_REGEX.test(value);
}

export function isProjectLicense(value: unknown): value is ProjectLicense {
	return value === 'cc-by-4.0' || value === 'cc0-1.0';
}

export function isLanguageCode(value: unknown): value is string {
	return typeof value === 'string' && LANGUAGE_CODE_REGEX.test(value);
}

export function isArtifactKind(value: unknown): value is ArtifactKind {
	return value === 'manuscript' || value === 'dataset' || value === 'supplement';
}

export function isReportCategory(value: unknown): value is ReportCategory {
	return (
		value === 'copyright' ||
		value === 'privacy' ||
		value === 'safety' ||
		value === 'spam' ||
		value === 'misconduct' ||
		value === 'other'
	);
}

export function isModerationActionKind(value: unknown): value is ModerationActionKind {
	return (
		value === 'takedown' ||
		value === 'restore' ||
		value === 'halt_project' ||
		value === 'unhalt_project' ||
		value === 'dismiss_report'
	);
}

/** Provider-agnostic content-addressed blob key matching Postgres constraint `object_blobs_key_format`. */
export function blobStorageKey(oid: string): string {
	const lower = oid.toLowerCase();
	if (!SHA256_HEX_REGEX.test(lower)) {
		throw new Error('oid must be a 64-character lowercase SHA-256 hex digest');
	}
	return `blobs/sha256/${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

/** Validate a relative artifact path matching Postgres `guard_published_artifact()`. */
export function sanitizeArtifactPath(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (trimmed.length < 1 || trimmed.length > 500) return null;
	if (trimmed.startsWith('/') || trimmed.endsWith('/')) return null;
	if (trimmed.includes('//') || trimmed.includes('\\')) return null;
	if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
	if (/(^|\/)\.\.?(\/|$)/.test(trimmed)) return null;
	return trimmed;
}

export function basenameFromPath(path: string): string {
	const parts = path.split('/');
	return parts[parts.length - 1] || 'download';
}

export function sanitizeDeclaredMime(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed || trimmed.length > 120) return null;
	return MIME_REGEX.test(trimmed) ? trimmed : null;
}

/** Deterministic 40-char hex revision hash for browser-only publishes without desktop Git commits. */
export async function computeWebRevisionHash(
	projectId: string,
	uploadId: string,
	oid: string,
	path: string
): Promise<string> {
	const full = await sha256Hex(`stoa-web-rev|${projectId}|${uploadId}|${oid}|${path}`);
	return full.slice(0, 40);
}
