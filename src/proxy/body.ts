/** Reading response bodies. Everything streams, because holding a response back would change how the page loads. */
import { pipeline, type Readable, type Transform } from 'node:stream';
import zlib from 'node:zlib';

const { BROTLI_OPERATION_FLUSH, Z_SYNC_FLUSH } = zlib.constants;
/** Browsers show what they got from a compressed body that ends early, so don't fail on it. */
const zlibOptions: zlib.ZlibOptions = { flush: Z_SYNC_FLUSH, finishFlush: Z_SYNC_FLUSH };

/** Splits a `Content-Encoding` header. The first coding was applied first. */
export function contentCodings(header: string | undefined): string[] {
	return (header ?? '')
		.split(',')
		.map((coding) => coding.trim().toLowerCase())
		.filter((coding) => coding && coding !== 'identity');
}

export function canDecode(codings: string[]): boolean {
	return codings.every((coding) => /^(gzip|x-gzip|deflate|br|zstd)$/.test(coding));
}

/**
 * Undoes the content codings of a body. Every chunk comes out as soon as its data is there. To stop early while no data
 * is coming, destroy the body: a generator can't be interrupted.
 */
export async function* decodeBody(body: Readable, codings: string[]): AsyncGenerator<Buffer> {
	let decoded = body;
	for (const coding of codings.toReversed()) {
		const decoder = coding === 'deflate' ? createDeflateDecoder(await peek(decoded)) : createDecoder(coding);
		// Errors reach the reader through the last stream, so there's nothing left to do in the callback.
		decoded = pipeline(decoded, decoder, () => {});
	}
	yield* decoded as AsyncIterable<Buffer>;
}

function createDecoder(coding: string): Transform {
	switch (coding) {
		case 'br':
			return zlib.createBrotliDecompress({ flush: BROTLI_OPERATION_FLUSH, finishFlush: BROTLI_OPERATION_FLUSH });
		case 'zstd':
			return zlib.createZstdDecompress();
		default:
			return zlib.createGunzip(zlibOptions);
	}
}

/** The standard asks for the zlib format, but some servers send raw deflate data, and browsers accept both. */
function createDeflateDecoder(start: Buffer): Transform {
	const [method = 0, flags = 0] = start;
	const hasZlibHeader = (method & 0x0f) === 8 && (method * 256 + flags) % 31 === 0;
	return hasZlibHeader ? zlib.createInflate(zlibOptions) : zlib.createInflateRaw(zlibOptions);
}

/** Returns the first chunk of a stream, and leaves it there for the next reader. */
async function peek(stream: Readable): Promise<Buffer> {
	for (;;) {
		const chunk = stream.read() as Buffer | null;
		if (chunk) {
			stream.unshift(chunk);
			return chunk;
		}
		if (stream.readableEnded || stream.destroyed) return Buffer.alloc(0);
		await new Promise<void>((resolve) => {
			const events = ['readable', 'end', 'close', 'error'];
			const listener = (): void => {
				for (const event of events) stream.off(event, listener);
				resolve();
			};
			for (const event of events) stream.on(event, listener);
		});
	}
}

export type ReadResult =
	| { complete: true; bytes: Buffer }
	/** The body is larger than the limit. `rest` starts with what was already read. */
	| { complete: false; rest: AsyncGenerator<Buffer> };

/** Reads a whole body, but gives it back as a stream when it's too large to hold. */
export async function readUpTo(limit: number, body: AsyncGenerator<Buffer>): Promise<ReadResult> {
	const chunks: Buffer[] = [];
	let size = 0;
	for (;;) {
		const next = await body.next();
		if (next.done) return { complete: true, bytes: Buffer.concat(chunks) };
		chunks.push(next.value);
		size += next.value.length;
		if (size > limit) return { complete: false, rest: concat(chunks, body) };
	}
}

async function* concat(first: Buffer[], rest: AsyncGenerator<Buffer>): AsyncGenerator<Buffer> {
	yield* first;
	yield* rest;
}
