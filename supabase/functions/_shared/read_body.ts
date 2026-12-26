// supabase/functions/_shared/read_body.ts

/** True when Content-Length is absent or a decimal byte count within `maxBytes`. */
export function declaredBodyWithinCap(header: string | null, maxBytes: number): boolean {
	if (header === null) return true;
	if (!/^\d+$/.test(header)) return false;
	const length = Number(header);
	return Number.isSafeInteger(length) && length <= maxBytes;
}

/**
 * Read a body stream until it ends or the next chunk would pass `maxBytes`.
 * The cap is in bytes, and it applies even when the caller has no Content-Length.
 */
export async function readBoundedStream(
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number
): Promise<Uint8Array | null> {
	if (!stream) return new Uint8Array(0);
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			if (total + value.byteLength > maxBytes) {
				await reader.cancel();
				return null;
			}
			chunks.push(value);
			total += value.byteLength;
		}
	} catch {
		await reader.cancel().catch(() => undefined);
		return null;
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/** Read a request body as text, refusing anything over `maxBytes`. */
export async function readRawBodyBounded(req: Request, maxBytes = 100_000): Promise<string | null> {
	if (!declaredBodyWithinCap(req.headers.get('content-length'), maxBytes)) return null;
	const bytes = await readBoundedStream(req.body, maxBytes);
	if (!bytes) return null;
	return new TextDecoder().decode(bytes);
}
