// supabase/functions/osf-webhook/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { hmacHex } from '../_shared/vendor/porch-bridge/index.ts';
import { handleOsfWebhook, type OsfWebhookDeps, type RecordOsfHeartbeatInput } from './handler.ts';

const WEBHOOK_SECRET = 'osf-webhook-test-secret';
const SIGNING_SECRET = 'heartbeat-signing-test-secret';
const PROJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function makeDeps(overrides: Partial<OsfWebhookDeps> = {}): OsfWebhookDeps {
	return {
		webhookSecret: WEBHOOK_SECRET,
		signingSecret: SIGNING_SECRET,
		findProjectByOsfNode: async (nodeId) => ({
			ok: true,
			projectId: nodeId === 'osf-node-1' ? PROJECT_ID : null
		}),
		recordOsfHeartbeat: async (input) => ({
			ok: true,
			data: { ok: true, duplicate: false, project_id: PROJECT_ID, delivery: input.deliveryId }
		}),
		...overrides
	};
}

Deno.test('osf-webhook verifies HMAC signature, strips private file names, and records signed heartbeat', async () => {
	const raw = JSON.stringify({
		event: 'file_updated',
		node_id: 'osf-node-1',
		delivery_id: 'deliv-42',
		path: '/private/unreleased-patient-table.csv'
	});
	const signature = await hmacHex(WEBHOOK_SECRET, raw);
	const seen: RecordOsfHeartbeatInput[] = [];

	const response = await handleOsfWebhook(
		new Request('https://fn.test', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-stoa-signature': signature
			},
			body: raw
		}),
		makeDeps({
			recordOsfHeartbeat: async (input) => {
				seen.push(input);
				return { ok: true, data: { ok: true, duplicate: false, project_id: PROJECT_ID } };
			}
		})
	);

	assertEquals(response.status, 200);
	assertEquals(await response.json(), { ok: true, duplicate: false, project_id: PROJECT_ID });
	assertEquals(seen.length, 1);
	assertEquals(seen[0]?.nodeId, 'osf-node-1');
	assertEquals(seen[0]?.deliveryId, 'deliv-42');
	assertEquals(seen[0]?.summary.includes('unreleased-patient-table'), false);
	assertEquals(seen[0]?.signature.length, 64);
	assertEquals(seen[0]?.nonce.length, 32);
});

Deno.test('osf-webhook rejects missing/bad signatures, malformed JSON, and unconfigured secrets', async () => {
	const raw = JSON.stringify({ event: 'file_updated', node_id: 'osf-node-1' });
	const badSig = await handleOsfWebhook(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-signature': '00'.repeat(32) },
			body: raw
		}),
		makeDeps()
	);
	assertEquals(badSig.status, 401);
	assertEquals(await badSig.json(), { ok: false, error: 'bad_signature' });

	const badJsonBody = '{not valid json';
	const badJsonSig = await hmacHex(WEBHOOK_SECRET, badJsonBody);
	const badJson = await handleOsfWebhook(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-signature': badJsonSig },
			body: badJsonBody
		}),
		makeDeps()
	);
	assertEquals(badJson.status, 400);

	const unconfigured = await handleOsfWebhook(
		new Request('https://fn.test', { method: 'POST', body: raw }),
		makeDeps({ webhookSecret: null })
	);
	assertEquals(unconfigured.status, 503);
});

Deno.test('osf-webhook ignores unknown nodes and forwards duplicate delivery results cleanly', async () => {
	const unknownRaw = JSON.stringify({
		event: 'file_updated',
		node_id: 'unknown-node',
		delivery_id: 'deliv-unknown'
	});
	const unknownRes = await handleOsfWebhook(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-signature': await hmacHex(WEBHOOK_SECRET, unknownRaw) },
			body: unknownRaw
		}),
		makeDeps()
	);
	assertEquals(unknownRes.status, 200);
	assertEquals(await unknownRes.json(), { ok: true, ignored: true, reason: 'unknown_node' });

	const dupRaw = JSON.stringify({
		event: 'file_updated',
		node_id: 'osf-node-1',
		delivery_id: 'deliv-repeat'
	});
	const dupRes = await handleOsfWebhook(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'x-stoa-signature': await hmacHex(WEBHOOK_SECRET, dupRaw) },
			body: dupRaw
		}),
		makeDeps({
			recordOsfHeartbeat: async () => ({
				ok: true,
				data: { ok: true, duplicate: true, project_id: PROJECT_ID }
			})
		})
	);
	assertEquals(dupRes.status, 200);
	assertEquals(await dupRes.json(), { ok: true, duplicate: true, project_id: PROJECT_ID });
});
