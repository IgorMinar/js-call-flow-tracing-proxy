import { describe, expect, test } from 'vitest';
import { chooseTreatment, describeRequest, hasOtherUses, type ResponseContext, type Treatment } from './classify.ts';

const JS = 'text/javascript; charset=utf-8';
const HTML = 'text/html; charset=utf-8';

function treatment(
	destination: string | undefined,
	contentType: string | undefined,
	{
		headers = {},
		fromServiceWorker = false,
		mayBeForwarded = true,
		...response
	}: Partial<ResponseContext> & {
		headers?: Record<string, string>;
		fromServiceWorker?: boolean;
		mayBeForwarded?: boolean;
	} = {},
): Treatment {
	const request = describeRequest(destination === undefined ? headers : { 'sec-fetch-dest': destination, ...headers }, {
		fromServiceWorker,
		mayBeForwarded,
	});
	return chooseTreatment(request, { status: 200, contentType, noSniff: false, isDownload: false, ...response });
}

describe('scripts', () => {
	test.each<[string, Treatment, Treatment]>([
		['a script', treatment('script', JS), 'script'],
		['an old JavaScript type', treatment('script', 'application/x-javascript'), 'script'],
		['a classic script with another type', treatment('script', 'text/plain'), 'script'],
		['the same with nosniff, which the browser blocks', treatment('script', 'text/plain', { noSniff: true }), 'none'],
		['JavaScript with nosniff', treatment('script', JS, { noSniff: true }), 'script'],
		['an image, which the browser blocks', treatment('script', 'image/png'), 'none'],
		['an error page', treatment('script', JS, { status: 404 }), 'none'],
		['a partial response', treatment('script', JS, { status: 206 }), 'none'],
		['fetched JavaScript, as from a service worker', treatment('empty', JS), 'script'],
		['JavaScript without a destination', treatment(undefined, JS), 'script'],
		['fetched text', treatment('empty', 'text/plain'), 'none'],
		['JSON', treatment('json', 'application/json'), 'none'],
		['a stylesheet', treatment('style', 'text/css'), 'none'],
		['a worklet', treatment('audioworklet', JS), 'none'],
	])('%s', (_name, actual, expected) => expect(actual).toBe(expected));
});

describe('data that the application reads', () => {
	const isData = { mayBeForwarded: false };
	test.each<[string, Treatment, Treatment]>([
		['fetched JavaScript', treatment('empty', JS, isData), 'none'],
		['fetched HTML', treatment('empty', HTML, isData), 'none'],
		['a script without a destination', treatment(undefined, JS, isData), 'script'],
		['a prefetched script', treatment('empty', JS, { ...isData, headers: { 'sec-purpose': 'prefetch' } }), 'script'],
		['what a service worker fetches', treatment('empty', JS, { ...isData, fromServiceWorker: true }), 'script'],
	])('%s', (_name, actual, expected) => expect(actual).toBe(expected));
});

test('only a response that loads in advance is for another use', () => {
	const otherUses = (headers: Record<string, string>, contentType: string | undefined, status = 200): boolean =>
		hasOtherUses(describeRequest(headers, { fromServiceWorker: false, mayBeForwarded: false }), {
			status,
			contentType,
		});
	const [script, data] = [{ 'sec-fetch-dest': 'script' }, { 'sec-fetch-dest': 'empty' }];
	expect([otherUses(script, JS), otherUses(data, JS), otherUses(data, HTML)]).toEqual([true, true, true]);
	expect(otherUses(data, undefined, 304)).toBe(true);
	expect(otherUses(data, 'application/json')).toBe(false);
	expect(otherUses({ 'sec-fetch-dest': 'image' }, undefined, 304)).toBe(false);
	expect(otherUses({ ...data, 'sec-purpose': 'prefetch' }, JS)).toBe(false);
});

describe('workers', () => {
	const sameOrigin = { 'sec-fetch-mode': 'same-origin' };
	const cors = { 'sec-fetch-mode': 'cors' };
	test.each<[string, Treatment, Treatment]>([
		['a worker', treatment('worker', JS, { headers: sameOrigin }), 'worker'],
		['a shared worker', treatment('sharedworker', JS, { headers: sameOrigin }), 'worker'],
		['a service worker', treatment('serviceworker', JS, { headers: sameOrigin }), 'service-worker'],
		['an import of a module worker', treatment('worker', JS, { headers: cors }), 'script'],
		['a worker behind a service worker', treatment('empty', JS, { headers: sameOrigin }), 'worker'],
		['a worker with the wrong type, which the browser blocks', treatment('worker', 'text/plain'), 'none'],
	])('%s', (_name, actual, expected) => expect(actual).toBe(expected));
});

describe('HTML', () => {
	test.each<[string, Treatment, Treatment]>([
		['a document', treatment('document', HTML), 'document'],
		['an iframe', treatment('iframe', HTML), 'document'],
		['an error page', treatment('document', HTML, { status: 500 }), 'document'],
		['a download', treatment('document', HTML, { isDownload: true }), 'none'],
		['a redirect', treatment('document', HTML, { status: 302 }), 'none'],
		['fetched HTML', treatment('empty', HTML, { headers: { 'sec-fetch-mode': 'cors' } }), 'fragment'],
		[
			'a navigation behind a service worker',
			treatment('empty', HTML, { headers: { 'upgrade-insecure-requests': '1' } }),
			'document',
		],
		['a page that a service worker caches', treatment('empty', HTML, { fromServiceWorker: true }), 'document'],
		['a prefetched document', treatment('empty', HTML, { headers: { 'sec-purpose': 'prefetch' } }), 'document'],
		[
			'a navigation on plain HTTP',
			treatment(undefined, HTML, { headers: { 'upgrade-insecure-requests': '1' } }),
			'document',
		],
		['fetched HTML on plain HTTP', treatment(undefined, HTML), 'fragment'],
		['HTML in place of a missing script', treatment('script', HTML), 'script'],
		['XHTML', treatment('document', 'application/xhtml+xml'), 'none'],
		['an image', treatment('image', HTML), 'none'],
	])('%s', (_name, actual, expected) => expect(actual).toBe(expected));
});
