// supabase/functions/_shared/http.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { asString, corsHeaders, isUuid, json, readJson } from './http.ts';

Deno.test('isUuid validates canonical UUID strings case-insensitively', () => {
	assertEquals(isUuid('11111111-1111-4111-8111-111111111111'), true);
	assertEquals(isUuid('ABCDEF01-2345-6789-ABCD-EF0123456789'), true);
	assertEquals(isUuid('not-a-uuid'), false);
	assertEquals(isUuid('11111111111141118111111111111111'), false);
	assertEquals(isUuid(null), false);
	assertEquals(isUuid(123), false);
});

Deno.test('asString trims non-empty strings and rejects empty or non-string values', () => {
	assertEquals(asString('  hello  '), 'hello');
	assertEquals(asString('   '), null);
	assertEquals(asString(''), null);
	assertEquals(asString(null), null);
	assertEquals(asString(42), null);
});

Deno.test('json serializes payloads with status and CORS headers', async () => {
	const res = json({ ok: true, count: 2 }, 201);
	assertEquals(res.status, 201);
	assertEquals(res.headers.get('content-type'), 'application/json');
	assertEquals(res.headers.get('access-control-allow-origin'), corsHeaders['Access-Control-Allow-Origin']);
	assertEquals(await res.json(), { ok: true, count: 2 });
});

Deno.test('readJson parses plain JSON objects and rejects arrays, primitives, invalid JSON, and oversized bodies', async () => {
	const valid = new Request('https://functions.stoa.test/api', {
		method: 'POST',
		body: JSON.stringify({ project_id: 'abc' })
	});
	assertEquals(await readJson(valid), { project_id: 'abc' });

	const arrayReq = new Request('https://functions.stoa.test/api', {
		method: 'POST',
		body: JSON.stringify([1, 2, 3])
	});
	assertEquals(await readJson(arrayReq), null);

	const primitiveReq = new Request('https://functions.stoa.test/api', {
		method: 'POST',
		body: JSON.stringify('just a string')
	});
	assertEquals(await readJson(primitiveReq), null);

	const invalidReq = new Request('https://functions.stoa.test/api', {
		method: 'POST',
		body: '{not json'
	});
	assertEquals(await readJson(invalidReq), null);

	const oversizedReq = new Request('https://functions.stoa.test/api', {
		method: 'POST',
		body: JSON.stringify({ text: 'a'.repeat(50) })
	});
	assertEquals(await readJson(oversizedReq, 20), null);
});
