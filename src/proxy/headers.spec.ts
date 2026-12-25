// cspell:ignore nopush

import type { IncomingMessage } from 'node:http';
import { describe, expect, test } from 'vitest';
import { EntityTags, removeLinkIntegrity, requestHeaders, responseHeaders, type LinkValue } from './headers.ts';

test('requestHeaders() drops what only concerns the connection', () => {
	const headers = requestHeaders(
		{
			':path': '/',
			connection: 'keep-alive, x-secret',
			'x-secret': '1',
			host: 'proxy.test',
			te: 'trailers',
			'accept-encoding': 'gzip, br;q=0.5, dcb, dcz, zstd',
			'available-dictionary': ':abc=:',
			cookie: 'a=1',
			accept: '*/*',
		},
		'app.test',
	);
	expect(headers).toEqual({
		host: 'app.test',
		'accept-encoding': 'gzip, br;q=0.5, zstd',
		cookie: 'a=1',
		accept: '*/*',
	});
});

test('responseHeaders() keeps repeated headers apart', () => {
	const rawHeaders = [
		'Set-Cookie',
		'a=1',
		'Set-Cookie',
		'b=2',
		'Alt-Svc',
		'h3',
		'Transfer-Encoding',
		'chunked',
		'X',
		'y',
	];
	const response = { rawHeaders, headers: {} } as Partial<IncomingMessage> as IncomingMessage;
	expect(responseHeaders(response)).toEqual({ 'set-cookie': ['a=1', 'b=2'], x: 'y' });
});

describe('EntityTags', () => {
	const tags = new EntityTags('1234');

	test.each(['"abc"', 'W/"abc"'])('%s survives a round trip', (etag) => {
		const response = { etag };
		tags.mark(response, 'script');
		expect(response.etag).not.toBe(etag);
		const request = { 'if-none-match': response.etag, 'if-modified-since': 'yesterday' };
		expect(tags.restore(request, { use: 'script', onlyMarked: true })).toBe(true);
		expect(request).toEqual({ 'if-none-match': etag });
	});

	test('asks for a new body when the cached one is from another run, for another use, or original', () => {
		const [otherRun, otherUse] = [{ etag: '"abc"' }, { etag: '"abc"' }];
		new EntityTags('9999').mark(otherRun, 'script');
		tags.mark(otherUse, 'worker');
		for (const etag of [otherRun.etag, otherUse.etag, '"abc"']) {
			const request = { 'if-none-match': etag };
			expect(tags.restore(request, { use: 'script', onlyMarked: true })).toBe(false);
			expect(request).toEqual({});
		}
	});

	test('leaves other requests alone', () => {
		const request = { 'if-none-match': '"abc"', 'if-modified-since': 'yesterday' };
		tags.restore(request, { use: 'empty', onlyMarked: false });
		expect(request).toEqual({ 'if-none-match': '"abc"', 'if-modified-since': 'yesterday' });
	});
});

test.each(['<', '<>\\"', '<>"', '<>;a="'])('removeLinkIntegrity() is fast for many %s', { timeout: 2000 }, (text) => {
	// The proxy accepts headers of this size.
	const value = text.repeat(250_000 / text.length);
	const found: LinkValue[] = [];
	removeLinkIntegrity(value, (link) => found.push(link));
	expect(found).toEqual([]);
});

test('removeLinkIntegrity() only touches scripts', () => {
	const found: LinkValue[] = [];
	const value =
		'</a.js>; rel=preload; as=script; integrity="sha256-a, b"; nopush, </b.css>; rel=preload; as=style; integrity=sha256-b, </c.js>; rel=modulepreload; integrity=sha256-c';
	expect(removeLinkIntegrity(value, (link) => found.push(link))).toBe(
		'</a.js>; rel=preload; as=script; nopush, </b.css>; rel=preload; as=style; integrity=sha256-b, </c.js>; rel=modulepreload',
	);
	expect(found.map(({ target, parameters }) => [target, parameters.get('integrity')])).toEqual([
		['/a.js', 'sha256-a, b'],
		['/c.js', 'sha256-c'],
	]);
});
