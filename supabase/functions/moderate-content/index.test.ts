// supabase/functions/moderate-content/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { readPublishingEnv } from '../_shared/publishing.ts';
import { handleModerateContent, type ModerationRpcParams } from './handler.ts';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const ARTIFACT_ID = '22222222-2222-4222-8222-222222222222';
const REPORT_ID = '33333333-3333-4333-8333-333333333333';
const ACTION_ID = '44444444-4444-4444-8444-444444444444';

const MODERATION_ON = readPublishingEnv({ STOA_MODERATION_ENABLED: 'true' });
const MODERATION_OFF = readPublishingEnv({});

function makeRequest(body: unknown, method = 'POST'): Request {
	return new Request('https://functions.stoa.test/moderate-content', {
		method,
		headers: { 'content-type': 'application/json' },
		body: method === 'POST' ? JSON.stringify(body) : undefined
	});
}

Deno.test('moderate-content handles OPTIONS, rejects GET, and returns 503 when disabled', async () => {
	const optionsRes = await handleModerateContent(makeRequest(null, 'OPTIONS'), {
		runtime: MODERATION_OFF,
		requireUser: async () => null
	});
	assertEquals(optionsRes.status, 200);

	const getRes = await handleModerateContent(makeRequest(null, 'GET'), {
		runtime: MODERATION_OFF,
		requireUser: async () => null
	});
	assertEquals(getRes.status, 405);

	const disabledRes = await handleModerateContent(
		makeRequest({
			project_id: PROJECT_ID,
			kind: 'halt_project',
			reason: 'Confirmed safety violation requiring immediate project halt.'
		}),
		{
			runtime: MODERATION_OFF,
			requireUser: async () => null
		}
	);
	assertEquals(disabledRes.status, 503);
	assertEquals(await disabledRes.json(), { ok: false, error: 'moderation_disabled' });
});

Deno.test('moderate-content requires auth and validates action fields', async () => {
	const unauth = await handleModerateContent(
		makeRequest({
			project_id: PROJECT_ID,
			kind: 'takedown',
			reason: 'Verified copyright claim with supporting documentation.'
		}),
		{
			runtime: MODERATION_ON,
			requireUser: async () => null
		}
	);
	assertEquals(unauth.status, 401);
	assertEquals(await unauth.json(), { ok: false, error: 'sign_in' });

	const authedDeps = {
		runtime: MODERATION_ON,
		requireUser: async () => ({
			applyModerationAction: async () => ({ data: ACTION_ID, error: null })
		})
	};

	const badKind = await handleModerateContent(
		makeRequest({
			project_id: PROJECT_ID,
			kind: 'delete_everything',
			reason: 'This reason is long enough to pass validation.'
		}),
		authedDeps
	);
	assertEquals(badKind.status, 400);

	const shortReason = await handleModerateContent(
		makeRequest({ project_id: PROJECT_ID, kind: 'halt_project', reason: 'too short' }),
		authedDeps
	);
	assertEquals(shortReason.status, 400);

	const longNotice = await handleModerateContent(
		makeRequest({
			project_id: PROJECT_ID,
			kind: 'takedown',
			reason: 'Verified copyright claim with supporting documentation.',
			public_notice: 'x'.repeat(501)
		}),
		authedDeps
	);
	assertEquals(longNotice.status, 400);

	const badReportId = await handleModerateContent(
		makeRequest({
			project_id: PROJECT_ID,
			kind: 'dismiss_report',
			report_id: 'not-a-uuid',
			reason: 'Reviewed report and found no policy violation.'
		}),
		authedDeps
	);
	assertEquals(badReportId.status, 400);
});

Deno.test('moderate-content maps forbidden, moderation_rejected, and unavailable RPC errors', async () => {
	const payload = {
		project_id: PROJECT_ID,
		kind: 'takedown',
		artifact_id: ARTIFACT_ID,
		reason: 'Verified copyright claim with supporting documentation.'
	};

	const forbiddenRes = await handleModerateContent(makeRequest(payload), {
		runtime: MODERATION_ON,
		requireUser: async () => ({
			applyModerationAction: async () => ({
				data: null,
				error: { code: '42501', message: 'moderator or admin role required' }
			})
		})
	});
	assertEquals(forbiddenRes.status, 403);
	assertEquals(await forbiddenRes.json(), { ok: false, error: 'forbidden' });

	const rejectedRes = await handleModerateContent(makeRequest(payload), {
		runtime: MODERATION_ON,
		requireUser: async () => ({
			applyModerationAction: async () => ({
				data: null,
				error: { code: 'P0001', message: 'artifact_id required for takedown' }
			})
		})
	});
	assertEquals(rejectedRes.status, 400);
	assertEquals(await rejectedRes.json(), {
		ok: false,
		error: 'moderation_rejected',
		detail: 'artifact_id required for takedown'
	});

	const unavailableRes = await handleModerateContent(makeRequest(payload), {
		runtime: MODERATION_ON,
		requireUser: async () => ({
			applyModerationAction: async () => ({
				data: null,
				error: { code: 'XX000', message: 'db down' }
			})
		})
	});
	assertEquals(unavailableRes.status, 502);
	assertEquals(await unavailableRes.json(), { ok: false, error: 'unavailable' });
});

Deno.test('moderate-content invokes apply_moderation_action with trimmed arguments and returns action_id', async () => {
	const rpcCalls: ModerationRpcParams[] = [];

	const res = await handleModerateContent(
		makeRequest({
			project_id: PROJECT_ID,
			kind: 'takedown',
			artifact_id: ARTIFACT_ID,
			report_id: REPORT_ID,
			reason: '  Verified takedown notice received from rights holder.  ',
			public_notice: '  Removed after review.  '
		}),
		{
			runtime: MODERATION_ON,
			requireUser: async () => ({
				applyModerationAction: async (params) => {
					rpcCalls.push(params);
					return { data: ACTION_ID, error: null };
				}
			})
		}
	);

	assertEquals(res.status, 200);
	assertEquals(await res.json(), { ok: true, action_id: ACTION_ID });
	assertEquals(rpcCalls, [
		{
			target_project_id: PROJECT_ID,
			action_kind: 'takedown',
			action_reason: 'Verified takedown notice received from rights holder.',
			target_artifact_id: ARTIFACT_ID,
			target_report_id: REPORT_ID,
			action_public_notice: 'Removed after review.'
		}
	]);
});
