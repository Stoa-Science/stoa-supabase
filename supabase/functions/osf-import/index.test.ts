// supabase/functions/osf-import/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { handleOsfImport, type OsfImportDeps } from './handler.ts';

const USER_ID = '11111111-1111-4111-8111-111111111111';

function makeDeps(overrides: Partial<OsfImportDeps> = {}): OsfImportDeps {
	return {
		clientId: 'osf-client-fixture',
		clientSecret: 'osf-secret-fixture',
		authBase: 'https://accounts.osf.io/oauth2',
		apiBase: 'https://api.osf.io/v2',
		porchOrigin: 'https://staging.example.test',
		oauthScope: 'osf.full_read',
		requireUserId: async () => USER_ID,
		...overrides
	};
}

Deno.test('osf-import handles CORS preflight, unauthenticated callers, and unconfigured state', async () => {
	const preflight = await handleOsfImport(new Request('https://fn.test', { method: 'OPTIONS' }), makeDeps({
		requireUserId: async () => null
	}));
	assertEquals(preflight.status, 200);

	const unauth = await handleOsfImport(
		new Request('https://fn.test', { method: 'POST', body: JSON.stringify({ action: 'authorize' }) }),
		makeDeps({ requireUserId: async () => null })
	);
	assertEquals(unauth.status, 401);

	const unconfigured = await handleOsfImport(
		new Request('https://fn.test', { method: 'POST', body: JSON.stringify({ action: 'authorize' }) }),
		makeDeps({ clientId: null, clientSecret: null })
	);
	assertEquals(unconfigured.status, 200);
	assertEquals(await unconfigured.json(), { ok: false, error: 'osf_not_configured' });
});

Deno.test('osf-import authorize enforces exact porch callback origin', async () => {
	const okRes = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({
				action: 'authorize',
				redirect_uri: 'https://staging.example.test/osf/callback',
				state: 'state-123'
			})
		}),
		makeDeps()
	);
	assertEquals(okRes.status, 200);
	const okBody = (await okRes.json()) as { ok: boolean; authorize_url: string };
	assertEquals(okBody.ok, true);
	assertEquals(okBody.authorize_url.startsWith('https://accounts.osf.io/oauth2/authorize?'), true);

	const badOrigin = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({
				action: 'authorize',
				redirect_uri: 'https://evil.example/osf/callback',
				state: 'state-123'
			})
		}),
		makeDeps()
	);
	assertEquals(badOrigin.status, 400);
});

Deno.test('osf-import exchange and files walk nested folders while refusing cross-origin SSRF links', async () => {
	const seen: { url: string; redirect?: RequestRedirect }[] = [];
	const fetchImpl: typeof fetch = async (url, init) => {
		const target = String(url);
		seen.push({ url: target, redirect: init?.redirect });
		if (target === 'https://accounts.osf.io/oauth2/token') {
			return new Response(JSON.stringify({ access_token: 'osf-token-fixture' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		}
		if (target === 'https://api.osf.io/v2/users/me/nodes/?page[size]=20') {
			return new Response(
				JSON.stringify({
					data: [{ id: 'node9', attributes: { title: 'Glacier Ice Cores' } }],
					links: { next: 'https://evil.example/v2/stolen' }
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.osf.io/v2/nodes/node9/files/osfstorage/') {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'folder-1',
							attributes: { kind: 'folder', name: 'data', materialized_path: '/data/' },
							relationships: {
								files: {
									links: {
										related: { href: 'https://api.osf.io/v2/nodes/node9/files/osfstorage/folder-1/' }
									}
								}
							}
						},
						{
							id: 'folder-evil',
							attributes: { kind: 'folder', name: 'ssrf', materialized_path: '/ssrf/' },
							relationships: {
								files: {
									links: {
										related: { href: 'http://169.254.169.254/latest/meta-data/' }
									}
								}
							}
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.osf.io/v2/nodes/node9/files/osfstorage/folder-1/') {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'file-1',
							attributes: {
								kind: 'file',
								name: 'cores.csv',
								materialized_path: '/data/cores.csv',
								size: 4096,
								date_modified: '2026-10-01T00:00:00Z'
							}
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response('unexpected', { status: 500 });
	};

	const exchangeRes = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({
				action: 'exchange',
				code: 'auth-code-1',
				redirect_uri: 'https://staging.example.test/osf/callback'
			})
		}),
		makeDeps({ fetchImpl })
	);
	assertEquals(exchangeRes.status, 200);
	assertEquals(await exchangeRes.json(), {
		ok: true,
		access_token: 'osf-token-fixture',
		nodes: [{ id: 'node9', title: 'Glacier Ice Cores' }]
	});

	const filesRes = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({
				action: 'files',
				access_token: 'osf-token-fixture',
				node_id: 'node9'
			})
		}),
		makeDeps({ fetchImpl })
	);
	assertEquals(filesRes.status, 200);
	assertEquals(await filesRes.json(), {
		ok: true,
		files: [
			{
				osf_file_id: 'file-1',
				name: 'cores.csv',
				path: '/data/cores.csv',
				size_bytes: 4096,
				modified_at: '2026-10-01T00:00:00.000Z'
			}
		]
	});

	// Cross-origin pagination and SSRF folder links were never fetched, and all requests disable redirects.
	assertEquals(seen.length, 4);
	assertEquals(
		seen.every((entry) => entry.redirect === 'error'),
		true
	);
});

Deno.test('osf-import public_node works without OAuth credentials, normalizes URLs, and maps error codes', async () => {
	const seenHeaders: Record<string, string>[] = [];
	const fetchImpl: typeof fetch = async (url, init) => {
		const target = String(url);
		seenHeaders.push((init?.headers as Record<string, string>) ?? {});
		if (target === 'https://api.osf.io/v2/nodes/b9m3k/') {
			return new Response(
				JSON.stringify({
					data: { id: 'b9m3k', attributes: { title: 'Alpine Stream Telemetry', public: true } }
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.osf.io/v2/nodes/b9m3k/files/osfstorage/') {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'f-pub-1',
							attributes: {
								kind: 'file',
								name: 'stream.csv',
								materialized_path: '/stream.csv',
								size: 512,
								date_modified: '2026-12-25T20:42:04.054702'
							}
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.osf.io/v2/nodes/empty1/') {
			return new Response(
				JSON.stringify({
					data: { id: 'empty1', attributes: { title: 'Addon Only Study', public: true } }
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.osf.io/v2/nodes/empty1/files/osfstorage/') {
			return new Response(JSON.stringify({ errors: [{ detail: 'Not found.' }] }), { status: 404 });
		}
		if (target === 'https://api.osf.io/v2/nodes/priv1/') {
			return new Response(JSON.stringify({ errors: [{ detail: 'Forbidden.' }] }), { status: 403 });
		}
		if (target === 'https://api.osf.io/v2/nodes/miss1/') {
			return new Response(JSON.stringify({ errors: [{ detail: 'Not found.' }] }), { status: 404 });
		}
		if (target === 'https://api.osf.io/v2/nodes/busy1/') {
			return new Response(JSON.stringify({ errors: [{ detail: 'Throttled.' }] }), { status: 429 });
		}
		return new Response('unexpected', { status: 500 });
	};

	const deps = makeDeps({ clientId: null, clientSecret: null, fetchImpl });

	const okRes = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({ action: 'public_node', node_id: 'https://osf.io/b9m3k/' })
		}),
		deps
	);
	assertEquals(okRes.status, 200);
	assertEquals(await okRes.json(), {
		ok: true,
		node: { id: 'b9m3k', title: 'Alpine Stream Telemetry' },
		files: [
			{
				osf_file_id: 'f-pub-1',
				name: 'stream.csv',
				path: '/stream.csv',
				size_bytes: 512,
				modified_at: '2026-12-25T20:42:04.054Z'
			}
		]
	});
	assertEquals(
		seenHeaders.every((headers) => !('Authorization' in headers)),
		true
	);

	const emptyRes = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({ action: 'public_node', node_id: 'empty1' })
		}),
		deps
	);
	assertEquals(emptyRes.status, 200);
	assertEquals(await emptyRes.json(), {
		ok: true,
		node: { id: 'empty1', title: 'Addon Only Study' },
		files: []
	});

	const privRes = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({ action: 'public_node', node_id: 'priv1' })
		}),
		deps
	);
	assertEquals(await privRes.json(), { ok: false, error: 'private_node' });

	const missRes = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({ action: 'public_node', node_id: 'miss1' })
		}),
		deps
	);
	assertEquals(await missRes.json(), { ok: false, error: 'not_found' });

	const busyRes = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({ action: 'public_node', node_id: 'busy1' })
		}),
		deps
	);
	assertEquals(await busyRes.json(), { ok: false, error: 'rate_limited' });

	const badRes = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({ action: 'public_node', node_id: 'https://evil.example/b9m3k' })
		}),
		deps
	);
	assertEquals(badRes.status, 400);
	assertEquals(await badRes.json(), { ok: false, error: 'invalid_node' });
});

Deno.test('osf-import rejects invalid node identifiers', async () => {
	const badNode = await handleOsfImport(
		new Request('https://fn.test', {
			method: 'POST',
			body: JSON.stringify({
				action: 'files',
				access_token: 'osf-token-fixture',
				node_id: '../secret'
			})
		}),
		makeDeps()
	);
	assertEquals(badNode.status, 400);
});
