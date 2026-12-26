// supabase/functions/heartbeat-confirm/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { issueHeartbeatToken, sha256Hex } from '../_shared/vendor/porch-bridge/index.ts';
import { handleHeartbeatConfirm, type ConsumeHeartbeatInput } from './handler.ts';

const SECRET = 'heartbeat-confirm-test-secret';
const PROJECT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NONCE = '0123456789abcdef0123456789abcdef';
const NOW_MS = 1_750_000_000_000;

Deno.test('heartbeat-confirm accepts a valid signed token and passes only the token hash to the database', async () => {
	const token = await issueHeartbeatToken(SECRET, {
		projectId: PROJECT_ID,
		nonce: NONCE,
		expiresAt: Math.floor(NOW_MS / 1000) + 3600
	});
	const expectedHash = await sha256Hex(token);
	const seen: ConsumeHeartbeatInput[] = [];

	const response = await handleHeartbeatConfirm(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ token, choice: 'paused' })
		}),
		{
			signingSecret: SECRET,
			nowMs: () => NOW_MS,
			consumeToken: async (input) => {
				seen.push(input);
				return { ok: true, data: { ok: true, project_id: PROJECT_ID, state: 'confirmed_paused' } };
			}
		}
	);

	assertEquals(response.status, 200);
	assertEquals(await response.json(), {
		ok: true,
		project_id: PROJECT_ID,
		state: 'confirmed_paused'
	});
	assertEquals(seen, [
		{ tokenHash: expectedHash, nonce: NONCE, projectId: PROJECT_ID, choice: 'paused' }
	]);
});

Deno.test('heartbeat-confirm rejects expired, tampered, invalid-choice, and unconfigured requests', async () => {
	const expired = await issueHeartbeatToken(SECRET, {
		projectId: PROJECT_ID,
		nonce: NONCE,
		expiresAt: Math.floor(NOW_MS / 1000) - 60
	});
	let dbCalled = false;
	const consumeToken = async () => {
		dbCalled = true;
		return { ok: true as const, data: { ok: true } };
	};

	const expiredRes = await handleHeartbeatConfirm(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ token: expired, choice: 'active' })
		}),
		{ signingSecret: SECRET, nowMs: () => NOW_MS, consumeToken }
	);
	assertEquals(expiredRes.status, 200);
	assertEquals(await expiredRes.json(), { ok: false, error: 'used_or_expired' });

	const tamperedRes = await handleHeartbeatConfirm(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ token: `${expired}tampered`, choice: 'active' })
		}),
		{ signingSecret: SECRET, nowMs: () => NOW_MS, consumeToken }
	);
	assertEquals(tamperedRes.status, 200);
	assertEquals(await tamperedRes.json(), { ok: false, error: 'used_or_expired' });
	assertEquals(dbCalled, false);

	const badChoice = await handleHeartbeatConfirm(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ token: expired, choice: 'halted' })
		}),
		{ signingSecret: SECRET, nowMs: () => NOW_MS, consumeToken }
	);
	assertEquals(badChoice.status, 400);

	const unconfigured = await handleHeartbeatConfirm(
		new Request('https://fn.test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ token: expired, choice: 'active' })
		}),
		{ signingSecret: null, nowMs: () => NOW_MS, consumeToken }
	);
	assertEquals(unconfigured.status, 503);
});
