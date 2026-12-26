// supabase/functions/content-report/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { readPublishingEnv } from '../_shared/publishing.ts';
import { handleContentReport, type ContentReportInsert, type ContentReportRow } from './handler.ts';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const ARTIFACT_ID = '22222222-2222-4222-8222-222222222222';
const REPORT_ID = '33333333-3333-4333-8333-333333333333';
const REPORTER_ID = '44444444-4444-4444-8444-444444444444';

const MODERATION_ON = readPublishingEnv({ STOA_MODERATION_ENABLED: 'true' });
const MODERATION_OFF = readPublishingEnv({});

function makeRequest(body: unknown, method = 'POST'): Request {
	return new Request('https://functions.stoa.test/content-report', {
		method,
		headers: { 'content-type': 'application/json' },
		body: method === 'POST' ? JSON.stringify(body) : undefined
	});
}

Deno.test('content-report handles OPTIONS, rejects GET, and returns 503 when moderation is disabled', async () => {
	const optionsRes = await handleContentReport(makeRequest(null, 'OPTIONS'), {
		runtime: MODERATION_OFF,
		requireUser: async () => null
	});
	assertEquals(optionsRes.status, 200);

	const getRes = await handleContentReport(makeRequest(null, 'GET'), {
		runtime: MODERATION_OFF,
		requireUser: async () => null
	});
	assertEquals(getRes.status, 405);

	const disabledRes = await handleContentReport(
		makeRequest({
			project_id: PROJECT_ID,
			category: 'copyright',
			body: 'This file reproduces a copyrighted manuscript without permission.'
		}),
		{
			runtime: MODERATION_OFF,
			requireUser: async () => null
		}
	);
	assertEquals(disabledRes.status, 503);
	assertEquals(await disabledRes.json(), { ok: false, error: 'moderation_disabled' });
});

Deno.test('content-report requires authentication and validates payload bounds', async () => {
	const unauthRes = await handleContentReport(
		makeRequest({
			project_id: PROJECT_ID,
			category: 'copyright',
			body: 'This file reproduces a copyrighted manuscript without permission.'
		}),
		{
			runtime: MODERATION_ON,
			requireUser: async () => null
		}
	);
	assertEquals(unauthRes.status, 401);
	assertEquals(await unauthRes.json(), { ok: false, error: 'sign_in' });

	const authedDeps = {
		runtime: MODERATION_ON,
		requireUser: async () => ({
			insertReport: async () => ({ data: null, error: null })
		})
	};

	const shortBody = await handleContentReport(
		makeRequest({ project_id: PROJECT_ID, category: 'spam', body: 'too short' }),
		authedDeps
	);
	assertEquals(shortBody.status, 400);
	assertEquals(await shortBody.json(), { ok: false, error: 'invalid_payload' });

	const longBody = await handleContentReport(
		makeRequest({ project_id: PROJECT_ID, category: 'spam', body: 'a'.repeat(4001) }),
		authedDeps
	);
	assertEquals(longBody.status, 400);

	const badCategory = await handleContentReport(
		makeRequest({
			project_id: PROJECT_ID,
			category: 'not_a_category',
			body: 'Detailed report body that is definitely over twenty characters.'
		}),
		authedDeps
	);
	assertEquals(badCategory.status, 400);

	const badArtifact = await handleContentReport(
		makeRequest({
			project_id: PROJECT_ID,
			artifact_id: 'bad-uuid',
			category: 'privacy',
			body: 'Detailed report body that is definitely over twenty characters.'
		}),
		authedDeps
	);
	assertEquals(badArtifact.status, 400);
});

Deno.test('content-report maps Postgres constraint, rate limit, ownership, and RLS errors', async () => {
	const validPayload = {
		project_id: PROJECT_ID,
		artifact_id: ARTIFACT_ID,
		category: 'privacy',
		body: 'Contains unredacted personal participant contact information.'
	};

	const cases: Array<{
		error: { code?: string; message: string };
		status: number;
		expectedError: string;
	}> = [
		{ error: { code: '23505', message: 'duplicate key value' }, status: 409, expectedError: 'duplicate_report' },
		{ error: { code: 'P0001', message: 'too many reports from this account' }, status: 429, expectedError: 'rate_limited' },
		{ error: { code: 'P0001', message: 'artifact does not belong to project' }, status: 400, expectedError: 'invalid_artifact' },
		{ error: { code: '42501', message: 'row-level security policy violation' }, status: 404, expectedError: 'project_not_reportable' },
		{ error: { code: 'XX000', message: 'unexpected db failure' }, status: 502, expectedError: 'unavailable' }
	];

	for (const testCase of cases) {
		const res = await handleContentReport(makeRequest(validPayload), {
			runtime: MODERATION_ON,
			requireUser: async () => ({
				insertReport: async () => ({ data: null, error: testCase.error })
			})
		});
		assertEquals(res.status, testCase.status);
		assertEquals(await res.json(), { ok: false, error: testCase.expectedError });
	}
});

Deno.test('content-report inserts trimmed report and returns 201', async () => {
	const inserted: ContentReportInsert[] = [];
	const created: ContentReportRow = {
		id: REPORT_ID,
		project_id: PROJECT_ID,
		artifact_id: ARTIFACT_ID,
		reporter_id: REPORTER_ID,
		category: 'misconduct',
		body: 'Duplicate figures appear across tables 2 and 4 without disclosure.',
		status: 'open',
		created_at: '2026-12-26T00:00:00.000Z'
	};

	const res = await handleContentReport(
		makeRequest({
			project_id: PROJECT_ID,
			artifact_id: ARTIFACT_ID,
			category: 'misconduct',
			body: '  Duplicate figures appear across tables 2 and 4 without disclosure.  '
		}),
		{
			runtime: MODERATION_ON,
			requireUser: async () => ({
				insertReport: async (row) => {
					inserted.push(row);
					return { data: created, error: null };
				}
			})
		}
	);

	assertEquals(res.status, 201);
	assertEquals(await res.json(), { ok: true, report: created });
	assertEquals(inserted, [
		{
			project_id: PROJECT_ID,
			artifact_id: ARTIFACT_ID,
			category: 'misconduct',
			body: 'Duplicate figures appear across tables 2 and 4 without disclosure.'
		}
	]);
});
