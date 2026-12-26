// Vendored copy of packages/porch-bridge/src/osf.ts from Stoa-Science/stoa-shared (tag v0.1.0). Keep in sync with that source.
// packages/porch-bridge/src/osf.ts
import { sha256Hex } from './sign.ts';

/** Public porch sentence. File names and paths stay out of this text. */
export const OSF_HEARTBEAT_SUMMARY = 'System update: active dataset revision logged via OSF';

const FILE_ACTIVITY = new Set([
	'file_added',
	'file_updated',
	'osf_storage_file_added',
	'osf_storage_file_updated',
	'github_file_added',
	'github_file_updated',
	'gitlab_file_added',
	'gitlab_file_updated',
	'bitbucket_file_added',
	'bitbucket_file_updated',
	's3_file_added',
	's3_file_updated',
	'figshare_file_added',
	'figshare_file_updated',
	'dataverse_file_added',
	'dataverse_file_updated',
	'box_file_added',
	'box_file_updated',
	'dropbox_file_added',
	'dropbox_file_updated',
	'googledrive_file_added',
	'googledrive_file_updated',
	'onedrive_file_added',
	'onedrive_file_updated',
	'owncloud_file_added',
	'owncloud_file_updated'
]);

const OSF_NODE_ID_PATTERN = /^[A-Za-z0-9_-]{3,64}$/;
const OSF_SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const OSF_RESERVED_SEGMENTS = new Set([
	'api',
	'collections',
	'dashboard',
	'institutions',
	'login',
	'logout',
	'meetings',
	'myprojects',
	'preprints',
	'profile',
	'register',
	'registries',
	'search',
	'settings',
	'support',
	'v2'
]);
const ISO_DATETIME_PATTERN =
	/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/i;

export interface OsfNode {
	id: string;
	title: string;
}

export interface OsfNodeDetail extends OsfNode {
	isPublic: boolean;
}

export interface OsfRemoteFile {
	id: string;
	name: string;
	path: string;
	sizeBytes: number | null;
	modifiedAt: string | null;
	kind: 'file' | 'folder';
	childrenUrl: string | null;
}

export interface OsfLogEntry {
	id: string;
	action: string;
	occurredAt: string;
	occurredAtMs: number;
}

export interface OsfPage<T> {
	items: T[];
	next: string | null;
}

export type OsfWebhookPlan =
	| { action: 'ignore'; reason: 'unparsed' | 'not_activity' }
	| { action: 'record'; nodeId: string; deliveryId: string | null; summary: string };

export function isOsfFileActivityAction(action: string | null | undefined): boolean {
	if (!action) return false;
	return FILE_ACTIVITY.has(action.trim());
}

/**
 * OSF API v2 returns naive UTC ISO-8601 strings with microsecond precision and no
 * trailing Z (for example 2026-12-25T20:42:04.054702). Normalize all timestamps to
 * canonical UTC ISO-8601 so Date comparisons and Postgres timestamptz stay exact.
 */
export function normalizeOsfTimestamp(value: unknown): string | null {
	const raw = asString(value);
	if (!raw) return null;
	const match = ISO_DATETIME_PATTERN.exec(raw);
	if (!match) return null;

	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6]);
	if (
		month < 1 ||
		month > 12 ||
		day < 1 ||
		day > 31 ||
		hour > 23 ||
		minute > 59 ||
		second > 59
	) {
		return null;
	}

	const fractional = match[7] ? `.${match[7].slice(0, 3).padEnd(3, '0')}` : '';
	const rawZone = match[8];
	const zone = rawZone
		? rawZone.toUpperCase() === 'Z'
			? 'Z'
			: rawZone.includes(':')
				? rawZone
				: `${rawZone.slice(0, 3)}:${rawZone.slice(3)}`
		: 'Z';
	const candidate = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${fractional}${zone}`;
	const parsedMs = Date.parse(candidate);
	if (!Number.isFinite(parsedMs)) return null;

	const date = new Date(parsedMs);
	if (zone === 'Z') {
		if (
			date.getUTCFullYear() !== year ||
			date.getUTCMonth() + 1 !== month ||
			date.getUTCDate() !== day
		) {
			return null;
		}
	}
	return date.toISOString();
}

/** Accept either a raw OSF node id or an osf.io / api.osf.io project URL. */
export function parseOsfNodeInput(raw: string | null | undefined): string | null {
	const trimmed = asString(raw);
	if (!trimmed) return null;

	if (!trimmed.includes('/') && !trimmed.includes(':') && !trimmed.includes('.')) {
		return OSF_NODE_ID_PATTERN.test(trimmed) ? trimmed : null;
	}

	const prefixed = /^(?:www\.|api\.)?osf\.io\//i.test(trimmed) ? `https://${trimmed}` : trimmed;
	let url: URL;
	try {
		url = new URL(prefixed);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' || url.username || url.password) return null;

	const host = url.hostname.toLowerCase();
	const segments = url.pathname.split('/').filter(Boolean);
	if (segments.length === 0) return null;

	if (host === 'osf.io' || host === 'www.osf.io') {
		const candidate = segments[0];
		if (!candidate || OSF_RESERVED_SEGMENTS.has(candidate.toLowerCase())) return null;
		return OSF_NODE_ID_PATTERN.test(candidate) ? candidate : null;
	}

	if (host === 'api.osf.io') {
		if (segments[0]?.toLowerCase() !== 'v2' || segments[1]?.toLowerCase() !== 'nodes') return null;
		const candidate = segments[2];
		if (!candidate) return null;
		return OSF_NODE_ID_PATTERN.test(candidate) ? candidate : null;
	}

	return null;
}

/** Build a safe canonical https://osf.io/<node_id>/ link, or null for unsafe values. */
export function buildOsfNodeUrl(nodeId: string | null | undefined): string | null {
	const trimmed = asString(nodeId);
	if (!trimmed || trimmed === '.' || trimmed === '..') return null;
	if (!OSF_SAFE_SEGMENT.test(trimmed)) return null;
	return `https://osf.io/${encodeURIComponent(trimmed)}/`;
}

export function osfCredentialsReady(
	clientId: string | null | undefined,
	clientSecret: string | null | undefined
): boolean {
	return Boolean(clientId && clientId.trim() && clientSecret && clientSecret.trim());
}

export function buildOsfAuthorizeUrl(input: {
	authBase: string;
	clientId: string;
	redirectUri: string;
	state: string;
	scope: string;
}): string {
	const url = new URL(`${input.authBase.replace(/\/$/, '')}/authorize`);
	url.searchParams.set('response_type', 'code');
	url.searchParams.set('client_id', input.clientId);
	url.searchParams.set('redirect_uri', input.redirectUri);
	url.searchParams.set('scope', input.scope);
	url.searchParams.set('state', input.state);
	return url.toString();
}

function isLoopbackHost(hostname: string): boolean {
	return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/** Only the porch callback may be used as an OAuth return address. */
export function safeOsfRedirect(value: string, allowedOrigin?: string | null): string | null {
	try {
		const url = new URL(value);
		if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
		if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) return null;
		if (url.username || url.password || url.search) return null;
		if (url.pathname !== '/osf/callback') return null;
		if (allowedOrigin && allowedOrigin.trim().length > 0) {
			const expected = new URL(allowedOrigin.trim());
			const bothLoopback = isLoopbackHost(url.hostname) && isLoopbackHost(expected.hostname);
			if (!bothLoopback && url.origin !== expected.origin) return null;
		}
		url.hash = '';
		return url.toString();
	} catch {
		return null;
	}
}

/** Keep OSF pagination and folder traversal pinned to the configured API origin. */
export function sameOriginUrl(candidate: string | null, baseUrl: string): string | null {
	if (!candidate) return null;
	try {
		const base = new URL(baseUrl);
		const target = new URL(candidate, base);
		if (target.username || target.password) return null;
		if (target.origin !== base.origin) return null;
		if (
			target.protocol !== 'https:' &&
			!(target.protocol === 'http:' && isLoopbackHost(target.hostname))
		) {
			return null;
		}
		return target.toString();
	} catch {
		return null;
	}
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function relationshipId(row: Record<string, unknown> | null, name: string): string | null {
	if (!row) return null;
	const relationships = asRecord(row.relationships);
	const relation = asRecord(relationships?.[name]);
	if (!relation) return null;
	if (Array.isArray(relation.data)) {
		for (const item of relation.data) {
			const id = asString(asRecord(item)?.id);
			if (id) return id;
		}
		return null;
	}
	const data = asRecord(relation.data);
	return asString(data?.id);
}

function linkHref(value: unknown): string | null {
	if (typeof value === 'string') return value;
	return asString(asRecord(value)?.href);
}

export function planOsfWebhook(body: unknown): OsfWebhookPlan {
	const row = asRecord(body);
	if (!row) return { action: 'ignore', reason: 'unparsed' };
	const data = asRecord(row.data);
	const dataAttributes = asRecord(data?.attributes);
	const meta = asRecord(row.meta);
	const eventName = data?.type === 'files' ? meta?.event_name : null;
	const event =
		asString(row.event) ??
		asString(meta?.event) ??
		asString(row.action) ??
		asString(dataAttributes?.action) ??
		asString(eventName);
	const nodeId =
		asString(row.node_id) ??
		asString(row.node) ??
		relationshipId(row, 'target') ??
		relationshipId(row, 'node') ??
		relationshipId(data, 'target') ??
		relationshipId(data, 'node');
	if (!event || !nodeId) return { action: 'ignore', reason: 'unparsed' };
	if (!isOsfFileActivityAction(event)) return { action: 'ignore', reason: 'not_activity' };
	const logFallbackId = data?.type === 'logs' ? asString(data.id) : null;
	const deliveryId =
		asString(row.delivery_id) ??
		asString(meta?.delivery_id) ??
		asString(meta?.webhook_id) ??
		(logFallbackId ? `osf-log:${logFallbackId}` : null);
	return {
		action: 'record',
		nodeId,
		deliveryId: deliveryId && deliveryId.length <= 200 ? deliveryId : null,
		summary: OSF_HEARTBEAT_SUMMARY
	};
}

function decodeOsfTitle(raw: string): string {
	return raw
		.replaceAll('&quot;', '"')
		.replaceAll('&#39;', "'")
		.replaceAll('&#x27;', "'")
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&amp;', '&');
}

export function parseOsfNodeDetail(body: unknown): OsfNodeDetail | null {
	const row = asRecord(body);
	const data = asRecord(row?.data);
	const id = asString(data?.id);
	if (!id) return null;
	const attributes = asRecord(data?.attributes);
	const title = decodeOsfTitle(asString(attributes?.title) ?? 'Untitled OSF project');
	return {
		id,
		title: title.slice(0, 200),
		isPublic: attributes?.public === true
	};
}

export function parseOsfNodePage(body: unknown): OsfPage<OsfNode> {
	const row = asRecord(body);
	const data = Array.isArray(row?.data) ? row.data : [];
	const items: OsfNode[] = [];
	for (const entry of data) {
		const item = asRecord(entry);
		const id = asString(item?.id);
		const title = decodeOsfTitle(asString(asRecord(item?.attributes)?.title) ?? 'Untitled OSF project');
		if (id) items.push({ id, title: title.slice(0, 200) });
	}
	const next = linkHref(asRecord(row?.links)?.next);
	return { items, next };
}

export function parseOsfFilePage(body: unknown): OsfPage<OsfRemoteFile> {
	const row = asRecord(body);
	const data = Array.isArray(row?.data) ? row.data : [];
	const items: OsfRemoteFile[] = [];
	for (const entry of data) {
		const item = asRecord(entry);
		const attributes = asRecord(item?.attributes);
		const id = asString(item?.id);
		const name = asString(attributes?.name);
		if (!id || !name) continue;
		const kind = attributes?.kind === 'folder' ? 'folder' : 'file';
		const path = asString(attributes?.materialized_path) ?? `/${name}`;
		const size =
			typeof attributes?.size === 'number' &&
			Number.isFinite(attributes.size) &&
			attributes.size >= 0
				? Math.trunc(attributes.size)
				: null;
		const modified = normalizeOsfTimestamp(attributes?.date_modified);
		const files = asRecord(asRecord(item?.relationships)?.files);
		const childrenUrl = kind === 'folder' ? linkHref(asRecord(asRecord(files?.links)?.related)) : null;
		items.push({
			id,
			name: name.slice(0, 500),
			path: path.slice(0, 1000),
			sizeBytes: size,
			modifiedAt: modified,
			kind,
			childrenUrl
		});
	}
	return { items, next: linkHref(asRecord(row?.links)?.next) };
}

export function parseOsfLogPage(body: unknown): OsfPage<OsfLogEntry> {
	const row = asRecord(body);
	const data = Array.isArray(row?.data) ? row.data : [];
	const items: OsfLogEntry[] = [];
	for (const entry of data) {
		const item = asRecord(entry);
		const attributes = asRecord(item?.attributes);
		const id = asString(item?.id);
		const action = asString(attributes?.action);
		const occurredAt = normalizeOsfTimestamp(attributes?.date);
		if (!id || !action || !occurredAt) continue;
		const occurredAtMs = Date.parse(occurredAt);
		if (!Number.isFinite(occurredAtMs)) continue;
		items.push({ id, action, occurredAt, occurredAtMs });
	}
	return { items, next: linkHref(asRecord(row?.links)?.next) };
}

/**
 * Pick the newest file-activity log strictly newer than sinceIso.
 * Scans every entry instead of trusting server sort order.
 */
export function pickLatestOsfActivityLog(
	logs: readonly OsfLogEntry[],
	sinceIso: string | null | undefined
): OsfLogEntry | null {
	let sinceMs = Number.NEGATIVE_INFINITY;
	if (sinceIso != null) {
		const normalizedSince = normalizeOsfTimestamp(sinceIso);
		if (!normalizedSince) return null;
		sinceMs = Date.parse(normalizedSince);
	}

	let latest: OsfLogEntry | null = null;
	for (const log of logs) {
		if (!isOsfFileActivityAction(log.action)) continue;
		if (!Number.isFinite(log.occurredAtMs) || log.occurredAtMs <= sinceMs) continue;
		if (
			!latest ||
			log.occurredAtMs > latest.occurredAtMs ||
			(log.occurredAtMs === latest.occurredAtMs && log.id > latest.id)
		) {
			latest = log;
		}
	}
	return latest;
}

/** Deterministic <= 200 char delivery_id for OSF log deduplication. */
export async function osfLogDeliveryId(logId: string): Promise<string> {
	const clean = logId.trim();
	const direct = `osf-log:${clean}`;
	if (direct.length <= 200) return direct;
	const digest = await sha256Hex(clean);
	return `osf-log:${digest.slice(0, 64)}`;
}
