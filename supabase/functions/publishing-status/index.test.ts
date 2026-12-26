// supabase/functions/publishing-status/index.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import {
	DEFAULT_DESKTOP_UPLOAD_MAX_BYTES,
	DEFAULT_PROJECT_QUOTA_BYTES,
	DEFAULT_WEB_UPLOAD_MAX_BYTES,
	readPublishingEnv
} from '../_shared/publishing.ts';
import { handlePublishingStatus } from './handler.ts';

function makeRequest(method = 'GET'): Request {
	return new Request('https://functions.stoa.test/publishing-status', { method });
}

Deno.test('publishing-status handles OPTIONS preflight and rejects unsupported methods', async () => {
	const optionsRes = handlePublishingStatus(makeRequest('OPTIONS'), readPublishingEnv({}));
	assertEquals(optionsRes.status, 200);
	assertEquals(await optionsRes.json(), { status: 'ok' });

	const deleteRes = handlePublishingStatus(makeRequest('DELETE'), readPublishingEnv({}));
	assertEquals(deleteRes.status, 405);
	assertEquals(await deleteRes.json(), { status: 'method_not_allowed' });
});

Deno.test('publishing-status returns quiet disabled defaults when env is unset', async () => {
	const res = handlePublishingStatus(makeRequest('GET'), readPublishingEnv({}));
	assertEquals(res.status, 200);
	assertEquals(await res.json(), {
		enabled: false,
		moderation_enabled: false,
		web_upload_max_bytes: DEFAULT_WEB_UPLOAD_MAX_BYTES,
		desktop_upload_max_bytes: DEFAULT_DESKTOP_UPLOAD_MAX_BYTES,
		project_quota_bytes: DEFAULT_PROJECT_QUOTA_BYTES
	});
});

Deno.test('publishing-status reports enabled capabilities without leaking storage config', async () => {
	const runtime = readPublishingEnv({
		STOA_PUBLISHING_ENABLED: 'true',
		STOA_MODERATION_ENABLED: 'true',
		STOA_OBJECT_STORE_ENDPOINT: 'https://objects.example.test',
		STOA_OBJECT_STORE_REGION: 'auto',
		STOA_OBJECT_STORE_BUCKET: 'private-bucket-name',
		STOA_OBJECT_STORE_ACCESS_KEY_ID: 'access-key-test',
		STOA_OBJECT_STORE_SECRET_ACCESS_KEY: 'secret-key-test',
		STOA_WEB_UPLOAD_MAX_BYTES: '1048576',
		STOA_DESKTOP_UPLOAD_MAX_BYTES: '2097152',
		STOA_PROJECT_QUOTA_BYTES: '4194304'
	});

	const res = handlePublishingStatus(makeRequest('POST'), runtime);
	assertEquals(res.status, 200);
	const raw = await res.text();
	assertEquals(JSON.parse(raw), {
		enabled: true,
		moderation_enabled: true,
		web_upload_max_bytes: 1_048_576,
		desktop_upload_max_bytes: 2_097_152,
		project_quota_bytes: 4_194_304
	});
	assertEquals(raw.includes('objects.example.test'), false);
	assertEquals(raw.includes('private-bucket-name'), false);
	assertEquals(raw.includes('access-key-test'), false);
	assertEquals(raw.includes('secret-key-test'), false);
});
