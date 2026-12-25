import { PassThrough, Readable } from 'node:stream';
import zlib from 'node:zlib';
import { describe, expect, test, vi } from 'vitest';
import { canDecode, contentCodings, decodeBody, readUpTo } from './body.ts';

const text = 'streamed text '.repeat(1000);

async function readAll(body: AsyncIterable<Buffer>): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of body) chunks.push(chunk);
	return Buffer.concat(chunks).toString();
}

describe('decodeBody()', () => {
	test.each<[string, Buffer]>([
		['', Buffer.from(text)],
		['gzip', zlib.gzipSync(text)],
		['br', zlib.brotliCompressSync(text)],
		['zstd', zlib.zstdCompressSync(text)],
		['deflate', zlib.deflateSync(text)],
		['deflate', zlib.deflateRawSync(text)],
		['gzip, br', zlib.brotliCompressSync(zlib.gzipSync(text))],
	])('decodes %j', async (header, bytes) => {
		const chunks = [bytes.subarray(0, 7), bytes.subarray(7)];
		expect(await readAll(decodeBody(Readable.from(chunks), contentCodings(header)))).toBe(text);
	});

	test('keeps what arrived when a compressed body ends early', async () => {
		const bytes = zlib.gzipSync(text);
		const decoded = await readAll(decodeBody(Readable.from([bytes.subarray(0, -8)]), ['gzip']));
		expect(decoded).toBe(text);
	});

	test('fails for corrupt data', async () => {
		await expect(readAll(decodeBody(Readable.from([Buffer.from('not gzip')]), ['gzip']))).rejects.toThrow();
	});

	test.each([
		['gzip', () => zlib.createGzip()],
		['br', () => zlib.createBrotliCompress()],
		['zstd', () => zlib.createZstdCompress()],
	])('passes %s chunks on without waiting for the next one', async (coding, createCompressor) => {
		const compressor = createCompressor();
		const decoded = decodeBody(compressor.pipe(new PassThrough()), [coding]);
		for (const part of ['one', 'two']) {
			compressor.write(part);
			compressor.flush();
			expect(String((await decoded.next()).value)).toBe(part);
		}
		compressor.end();
		expect((await decoded.next()).done).toBe(true);
	});

	test('releases the source when the reader stops early', async () => {
		const source = new PassThrough();
		source.write(zlib.gzipSync(text));
		const decoded = decodeBody(source, ['gzip']);
		await decoded.next();
		await decoded.return(undefined);
		await vi.waitFor(() => expect(source.destroyed).toBe(true));
	});

	test('ends when the source is destroyed while the reader waits', async () => {
		const source = new PassThrough();
		const next = decodeBody(source, ['gzip']).next();
		source.destroy();
		await expect(next).rejects.toThrow('Premature close');
	});
});

test('canDecode() knows its limits', () => {
	expect(canDecode(['gzip', 'br'])).toBe(true);
	expect(canDecode(['dcb'])).toBe(false);
});

test('readUpTo() gives an oversized body back completely', async () => {
	const small = await readUpTo(10, decodeBody(Readable.from([Buffer.from('small')]), []));
	expect(small).toMatchObject({ complete: true });
	const large = await readUpTo(
		3,
		decodeBody(Readable.from([Buffer.from('ab'), Buffer.from('cd'), Buffer.from('ef')]), []),
	);
	expect(large.complete).toBe(false);
	if (!large.complete) expect(await readAll(large.rest)).toBe('abcdef');
});
