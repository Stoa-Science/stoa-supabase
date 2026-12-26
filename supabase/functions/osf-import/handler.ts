// supabase/functions/osf-import/handler.ts
import {
	buildOsfAuthorizeUrl,
	osfCredentialsReady,
	parseOsfFilePage,
	parseOsfNodeDetail,
	parseOsfNodeInput,
	parseOsfNodePage,
	safeOsfRedirect,
	sameOriginUrl,
	type OsfRemoteFile
} from '../_shared/vendor/porch-bridge/index.ts';
import { asString, json, readJson } from '../_shared/http.ts';

export interface ImportedFile {
	osf_file_id: string;
	name: string;
	path: string;
	size_bytes: number | null;
	modified_at: string | null;
}

export interface OsfImportDeps {
	clientId: string | null;
	clientSecret: string | null;
	authBase: string;
	apiBase: string;
	porchOrigin: string | null;
	oauthScope: string;
	requireUserId: (req: Request) => Promise<string | null>;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	walkTimeoutMs?: number;
	nowMs?: () => number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_WALK_TIMEOUT_MS = 20_000;

class OsfHttpError extends Error {
	readonly status: number;

	constructor(status: number) {
		super(`osf ${status}`);
		this.status = status;
	}
}

export async function handleOsfImport(req: Request, deps: OsfImportDeps): Promise<Response> {
	if (req.method === 'OPTIONS') return json({ ok: true });
	if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);

	const userId = await deps.requireUserId(req);
	if (!userId) return json({ ok: false, error: 'sign_in' }, 401);

	const body = await readJson(req, 32_768);
	if (!body) return json({ ok: false, error: 'incomplete' }, 400);
	const action = asString(body.action);
	const fetchImpl = deps.fetchImpl ?? fetch;
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const walkTimeoutMs = deps.walkTimeoutMs ?? DEFAULT_WALK_TIMEOUT_MS;
	const nowMs = deps.nowMs ?? Date.now;

	if (action === 'public_node') {
		const rawNode = asString(body.node_id) ?? asString(body.node_url);
		const nodeId = parseOsfNodeInput(rawNode ?? '');
		if (!nodeId) return json({ ok: false, error: 'invalid_node' }, 400);

		const deadlineMs = nowMs() + walkTimeoutMs;
		try {
			const nodeBody = await osfGet(
				`${deps.apiBase.replace(/\/$/, '')}/nodes/${encodeURIComponent(nodeId)}/`,
				deps.apiBase,
				null,
				fetchImpl,
				timeoutMs,
				deadlineMs,
				nowMs
			);
			const node = parseOsfNodeDetail(nodeBody);
			if (!node) return json({ ok: false, error: 'not_found' });
			if (!node.isPublic) return json({ ok: false, error: 'private_node' });

			const files = await collectFiles(
				deps.apiBase,
				null,
				node.id,
				fetchImpl,
				timeoutMs,
				deadlineMs,
				nowMs,
				true
			);
			return json({
				ok: true,
				node: { id: node.id, title: node.title },
				files
			});
		} catch (caught) {
			return mapPublicOsfError(caught);
		}
	}

	if (!osfCredentialsReady(deps.clientId, deps.clientSecret)) {
		return json({ ok: false, error: 'osf_not_configured' });
	}

	if (action === 'authorize') {
		const redirect = safeOsfRedirect(asString(body.redirect_uri) ?? '', deps.porchOrigin);
		const state = asString(body.state);
		if (!redirect || !state || state.length > 200) {
			return json({ ok: false, error: 'incomplete' }, 400);
		}
		return json({
			ok: true,
			authorize_url: buildOsfAuthorizeUrl({
				authBase: deps.authBase,
				clientId: deps.clientId ?? '',
				redirectUri: redirect,
				state,
				scope: deps.oauthScope
			})
		});
	}

	if (action === 'exchange') {
		const redirect = safeOsfRedirect(asString(body.redirect_uri) ?? '', deps.porchOrigin);
		const code = asString(body.code);
		if (!redirect || !code) return json({ ok: false, error: 'incomplete' }, 400);
		const token = await exchangeCode(
			deps.authBase,
			deps.clientId ?? '',
			deps.clientSecret ?? '',
			code,
			redirect,
			fetchImpl,
			timeoutMs
		);
		if (!token) return json({ ok: false, error: 'osf_unreachable' });
		const deadlineMs = nowMs() + walkTimeoutMs;
		try {
			const nodes = await listNodes(deps.apiBase, token, fetchImpl, timeoutMs, deadlineMs, nowMs);
			return json({ ok: true, access_token: token, nodes });
		} catch (caught) {
			console.error(caught instanceof Error ? caught.message : 'osf nodes failed');
			if (caught instanceof OsfHttpError && caught.status === 429) {
				return json({ ok: false, error: 'rate_limited' });
			}
			return json({ ok: false, error: 'osf_unreachable' });
		}
	}

	if (action === 'files') {
		const token = asString(body.access_token);
		const nodeId = asString(body.node_id);
		if (!token || !nodeId || !/^[A-Za-z0-9_-]{1,64}$/.test(nodeId)) {
			return json({ ok: false, error: 'incomplete' }, 400);
		}
		const deadlineMs = nowMs() + walkTimeoutMs;
		try {
			const files = await collectFiles(
				deps.apiBase,
				token,
				nodeId,
				fetchImpl,
				timeoutMs,
				deadlineMs,
				nowMs,
				true
			);
			return json({ ok: true, files });
		} catch (caught) {
			console.error(caught instanceof Error ? caught.message : 'osf files failed');
			if (caught instanceof OsfHttpError && caught.status === 429) {
				return json({ ok: false, error: 'rate_limited' });
			}
			return json({ ok: false, error: 'osf_unreachable' });
		}
	}

	return json({ ok: false, error: 'incomplete' }, 400);
}

function mapPublicOsfError(caught: unknown): Response {
	if (caught instanceof OsfHttpError) {
		if (caught.status === 401 || caught.status === 403) {
			return json({ ok: false, error: 'private_node' });
		}
		if (caught.status === 404 || caught.status === 410) {
			return json({ ok: false, error: 'not_found' });
		}
		if (caught.status === 429) {
			return json({ ok: false, error: 'rate_limited' });
		}
	}
	console.error(caught instanceof Error ? caught.message : 'osf public lookup failed');
	return json({ ok: false, error: 'osf_unreachable' });
}

async function exchangeCode(
	authBase: string,
	clientId: string,
	clientSecret: string,
	code: string,
	redirect: string,
	fetchImpl: typeof fetch,
	timeoutMs: number
): Promise<string | null> {
	try {
		const response = await fetchImpl(`${authBase.replace(/\/$/, '')}/token`, {
			method: 'POST',
			redirect: 'error',
			signal: AbortSignal.timeout(timeoutMs),
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded',
				Accept: 'application/json'
			},
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				code,
				redirect_uri: redirect,
				client_id: clientId,
				client_secret: clientSecret
			})
		});
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			return null;
		}
		const payload = (await response.json()) as { access_token?: unknown };
		return typeof payload.access_token === 'string' ? payload.access_token : null;
	} catch {
		return null;
	}
}

async function osfGet(
	url: string,
	apiBase: string,
	token: string | null,
	fetchImpl: typeof fetch,
	timeoutMs: number,
	deadlineMs: number,
	nowMs: () => number
): Promise<unknown> {
	const safeUrl = sameOriginUrl(url, apiBase);
	if (!safeUrl) throw new Error('osf cross-origin link refused');
	const remainingMs = deadlineMs - nowMs();
	if (remainingMs <= 0) throw new Error('osf walk deadline exceeded');

	const headers: Record<string, string> = {
		Accept: 'application/vnd.api+json'
	};
	if (token) headers.Authorization = `Bearer ${token}`;

	const response = await fetchImpl(safeUrl, {
		redirect: 'error',
		signal: AbortSignal.timeout(Math.min(timeoutMs, remainingMs)),
		headers
	});
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new OsfHttpError(response.status);
	}
	return response.json();
}

async function listNodes(
	apiBase: string,
	token: string,
	fetchImpl: typeof fetch,
	timeoutMs: number,
	deadlineMs: number,
	nowMs: () => number
): Promise<{ id: string; title: string }[]> {
	const nodes: { id: string; title: string }[] = [];
	let page: string | null = `${apiBase.replace(/\/$/, '')}/users/me/nodes/?page[size]=20`;
	while (page && nodes.length < 40) {
		const body = await osfGet(page, apiBase, token, fetchImpl, timeoutMs, deadlineMs, nowMs);
		const parsed = parseOsfNodePage(body);
		nodes.push(...parsed.items);
		page = sameOriginUrl(parsed.next, apiBase);
	}
	return nodes.slice(0, 40);
}

async function collectFiles(
	apiBase: string,
	token: string | null,
	nodeId: string,
	fetchImpl: typeof fetch,
	timeoutMs: number,
	deadlineMs: number,
	nowMs: () => number,
	allowMissingRoot: boolean
): Promise<ImportedFile[]> {
	const rootUrl = `${apiBase.replace(/\/$/, '')}/nodes/${encodeURIComponent(nodeId)}/files/osfstorage/`;
	const files: ImportedFile[] = [];
	const queue: { url: string; depth: number }[] = [{ url: rootUrl, depth: 0 }];
	const seen = new Set<string>();
	while (queue.length > 0 && files.length < 100) {
		const current = queue.shift();
		if (!current || current.depth > 3 || seen.has(current.url)) continue;
		seen.add(current.url);
		let page: string | null = current.url;
		while (page && files.length < 100) {
			let body: unknown;
			try {
				body = await osfGet(page, apiBase, token, fetchImpl, timeoutMs, deadlineMs, nowMs);
			} catch (caught) {
				if (allowMissingRoot && page === rootUrl && caught instanceof OsfHttpError && caught.status === 404) {
					return [];
				}
				throw caught;
			}
			const parsed = parseOsfFilePage(body);
			for (const item of parsed.items) {
				if (files.length >= 100) break;
				queueFile(item, apiBase, files, queue, current.depth);
			}
			page = sameOriginUrl(parsed.next, apiBase);
		}
	}
	return files;
}

function queueFile(
	item: OsfRemoteFile,
	apiBase: string,
	files: ImportedFile[],
	queue: { url: string; depth: number }[],
	depth: number
): void {
	if (item.kind === 'folder') {
		const safeChildren = sameOriginUrl(item.childrenUrl, apiBase);
		if (safeChildren) queue.push({ url: safeChildren, depth: depth + 1 });
		return;
	}
	files.push({
		osf_file_id: item.id,
		name: item.name,
		path: item.path,
		size_bytes: item.sizeBytes,
		modified_at: item.modifiedAt
	});
}
