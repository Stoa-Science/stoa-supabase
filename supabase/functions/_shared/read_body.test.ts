// supabase/functions/_shared/read_body.test.ts
import { assertEquals } from 'jsr:@std/assert@1';
import { declaredBodyWithinCap, readBoundedStream, readRawBodyBounded } from './read_body.ts';

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(chunk);
			}
			controller.close();
		}
	});
}

Deno.test('declaredBodyWithinCap accepts absent or valid decimal lengths within cap', () => {
	assertEquals(declaredBodyWithinCap(null, 100), true);
	assertEquals(declaredBodyWithinCap('0', 100), true);
	assertEquals(declaredBodyWithinCap('100', 100), true);
	assertEquals(declaredBodyWithinCap('101', 100), false);
	assertEquals(declaredBodyWithinCap('-1', 100), false);
	assertEquals(declaredBodyWithinCap('10.5', 100), false);
	assertEquals(declaredBodyWithinCap(' 10 ', 100), false);
	assertEquals(declaredBodyWithinCap('99999999999999999999999', 100), false);
});

Deno.test('readBoundedStream handles null streams, multi-chunk UTF-8, and exact boundary', async () => {
	const empty = await readBoundedStream(null, 10);
	assertEquals(empty?.byteLength, 0);

	const encoder = new TextEncoder();
	const part1 = encoder.encode('hello ');
	const part2 = encoder.encode('world');
	const combined = await readBoundedStream(streamFromChunks([part1, new Uint8Array(0), part2]), 11);
	assertEquals(new TextDecoder().decode(combined ?? new Uint8Array()), 'hello world');
});

Deno.test('readBoundedStream cancels and returns null when chunks exceed cap', async () => {
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new Uint8Array(6));
		},
		cancel() {
			cancelled = true;
		}
	});
	const result = await readBoundedStream(stream, 10);
	assertEquals(result, null);
	assertEquals(cancelled, true);
});

Deno.test('readBoundedStream returns null cleanly when the stream errors', async () => {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.error(new Error('reset'));
		}
	});
	assertEquals(await readBoundedStream(stream, 100), null);
});

Deno.test('readRawBodyBounded enforces Content-Length and streaming caps', async () => {
	const okReq = new Request('https://functions.stoa.test/hook', {
		method: 'POST',
		headers: { 'content-length': '5' },
		body: 'hello'
	});
	assertEquals(await readRawBodyBounded(okReq, 5), 'hello');

	const declaredTooLarge = new Request('https://functions.stoa.test/hook', {
		method: 'POST',
		headers: { 'content-length': '11' },
		body: 'short'
	});
	assertEquals(await readRawBodyBounded(declaredTooLarge, 10), null);

	const streamedTooLarge = new Request('https://functions.stoa.test/hook', {
		method: 'POST',
		body: streamFromChunks([new TextEncoder().encode('123456'), new TextEncoder().encode('78901')])
	});
	assertEquals(await readRawBodyBounded(streamedTooLarge, 10), null);
});
