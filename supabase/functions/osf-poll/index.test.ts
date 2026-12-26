// supabase/functions/osf-poll/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import {
	OSF_HEARTBEAT_SUMMARY,
	heartbeatRecordMessage,
	hmacHex
} from '../_shared/vendor/porch-bridge/index.ts';
import {
	handleOsfPoll,
	type OsfPollDeps,
	type OsfPollProjectRow,
	type RecordOsfHeartbeatInput
} from './handler.ts';

const DISPATCH_SECRET = 'dispatch-secret-fixture';
const SIGNING_SECRET = 'signing-secret-fixture';
const PROJECT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function makeDeps(
	projects: OsfPollProjectRow[],
	overrides: Partial<OsfPollDeps> = {}
): OsfPollDeps {
	return {
		dispatchSecret: DISPATCH_SECRET,
		signingSecret: SIGNING_SECRET,
		apiBase: 'https://api.osf.io/v2',
		paceMs: 0,
		store: {
			listLinkedProjects: async () => ({ ok: true, projects }),
			recordOsfHeartbeat: async (input) => ({
				ok: true,
				data: { ok: true, duplicate: false, project_id: input.nodeId }
			})
		},
		...overrides
	};
}

Deno.test('osf-poll enforces x-stoa-dispatch-secret and signing configuration', async () => {
	const preflight = await handleOsfPoll(new Request('https://fn.test', { method: 'OPTIONS' }), makeDeps([]));
	assertEquals(preflight.status, 200);

	const noSecret = await handleOsfPoll(new Request('https://fn.test', { method: 'POST' }), makeDeps([]));
	assertEquals(noSecret.status, 401);

	const wrongSecret = await handleOsfPoll(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-dispatch-secret': 'wrong-secret' }
		}),
		makeDeps([])
	);
	assertEquals(wrongSecret.status, 401);

	const missingSigning = await handleOsfPoll(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-dispatch-secret': DISPATCH_SECRET }
		}),
		makeDeps([], { signingSecret: null })
	);
	assertEquals(missingSigning.status, 503);
});

Deno.test('osf-poll records signed heartbeats for new file logs, skips unchanged/private nodes, and tracks duplicates', async () => {
	const recorded: RecordOsfHeartbeatInput[] = [];
	const projects: OsfPollProjectRow[] = [
		{
			id: PROJECT_A,
			osf_node_id: 'b9m3k',
			status: 'active',
			last_verified_at: '2026-12-20T00:00:00Z'
		},
		{
			id: PROJECT_B,
			osf_node_id: 'dup01',
			status: 'paused',
			last_verified_at: '2026-12-10T00:00:00Z'
		},
		{
			id: PROJECT_C,
			osf_node_id: 'priv1',
			status: 'active',
			last_verified_at: '2026-12-01T00:00:00Z'
		},
		{
			id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
			osf_node_id: 'old01',
			status: 'active',
			last_verified_at: '2026-12-26T00:00:00Z'
		}
	];

	const fetchImpl: typeof fetch = async (url, init) => {
		assertEquals(init?.redirect, 'error');
		const target = String(url);
		if (target === 'https://api.osf.io/v2/nodes/b9m3k/logs/?page[size]=10') {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'log-comment',
							attributes: { action: 'comment_added', date: '2026-12-25T23:00:00.000000' }
						},
						{
							id: 'log-file-2',
							attributes: {
								action: 'osf_storage_file_updated',
								date: '2026-12-25T20:42:04.054702',
								params: { path: '/secret-patient-table.csv' }
							}
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.osf.io/v2/nodes/dup01/logs/?page[size]=10') {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'log-dup',
							attributes: { action: 'osf_storage_file_added', date: '2026-12-15T12:00:00.000000' }
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		if (target === 'https://api.osf.io/v2/nodes/priv1/logs/?page[size]=10') {
			return new Response(JSON.stringify({ errors: [{ detail: 'Forbidden' }] }), { status: 403 });
		}
		if (target === 'https://api.osf.io/v2/nodes/old01/logs/?page[size]=10') {
			return new Response(
				JSON.stringify({
					data: [
						{
							id: 'log-old',
							attributes: { action: 'osf_storage_file_updated', date: '2026-12-25T00:00:00.000000' }
						}
					]
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		}
		return new Response('unexpected', { status: 500 });
	};

	const response = await handleOsfPoll(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-dispatch-secret': DISPATCH_SECRET }
		}),
		makeDeps(projects, {
			fetchImpl,
			store: {
				listLinkedProjects: async () => ({ ok: true, projects }),
				recordOsfHeartbeat: async (input) => {
					recorded.push(input);
					if (input.nodeId === 'dup01') {
						return { ok: true, data: { ok: true, duplicate: true, project_id: PROJECT_B } };
					}
					return { ok: true, data: { ok: true, duplicate: false, project_id: PROJECT_A } };
				}
			}
		})
	);

	assertEquals(response.status, 200);
	assertEquals(await response.json(), {
		ok: true,
		checked: 4,
		recorded: 1,
		duplicates: 1,
		unchanged: 1,
		skipped: 1,
		errors: 0,
		rate_limited: false
	});

	assertEquals(recorded.length, 2);
	const first = recorded[0];
	assertEquals(first?.nodeId, 'b9m3k');
	assertEquals(first?.deliveryId, 'osf-log:log-file-2');
	assertEquals(first?.summary, OSF_HEARTBEAT_SUMMARY);
	assertEquals(first?.summary.includes('secret-patient-table'), false);
	const expectedSig = await hmacHex(
		SIGNING_SECRET,
		heartbeatRecordMessage({
			projectId: PROJECT_A,
			source: 'osf',
			summary: OSF_HEARTBEAT_SUMMARY,
			nonce: first?.nonce ?? ''
		})
	);
	assertEquals(first?.signature, expectedSig);
});

Deno.test('osf-poll stops immediately on OSF 429 rate limits and isolates per-project errors', async () => {
	const seen: string[] = [];
	const projects: OsfPollProjectRow[] = [
		{ id: PROJECT_A, osf_node_id: 'err01', status: 'active', last_verified_at: '2026-12-01T00:00:00Z' },
		{ id: PROJECT_B, osf_node_id: 'lim01', status: 'active', last_verified_at: '2026-12-01T00:00:00Z' },
		{ id: PROJECT_C, osf_node_id: 'never', status: 'active', last_verified_at: '2026-12-01T00:00:00Z' }
	];

	const fetchImpl: typeof fetch = async (url) => {
		const target = String(url);
		seen.push(target);
		if (target.includes('/err01/')) return new Response('boom', { status: 502 });
		if (target.includes('/lim01/')) return new Response('slow down', { status: 429 });
		return new Response(JSON.stringify({ data: [] }), { status: 200 });
	};

	const response = await handleOsfPoll(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-dispatch-secret': DISPATCH_SECRET }
		}),
		makeDeps(projects, { fetchImpl })
	);

	assertEquals(response.status, 200);
	assertEquals(await response.json(), {
		ok: true,
		checked: 2,
		recorded: 0,
		duplicates: 0,
		unchanged: 0,
		skipped: 0,
		errors: 2,
		rate_limited: true
	});
	assertEquals(seen.length, 2);
});
