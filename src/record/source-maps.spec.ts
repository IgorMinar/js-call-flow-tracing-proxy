import type { LookupFunction } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { startOrigin, type Origin, type Website } from '../proxy/testing/origin.ts';
import { testUpstream } from '../proxy/testing/tools.ts';
import { findSourceMapUrl, SourceMapLoader, type ScriptWithSource } from './source-maps.ts';

const MAP = JSON.stringify({ version: 3, sources: ['app.ts'], names: [], mappings: 'AAAA' });

let origin: Origin | undefined;
let loader: SourceMapLoader | undefined;
afterEach(async () => {
	loader?.close();
	await origin?.close();
	origin = undefined;
});

let nextHash = 0;
const createScript = (url: string, source: string, sourceMapUrl?: string): ScriptWithSource => ({
	id: 0,
	baseId: 0,
	hash: String(nextHash++),
	kind: 'script',
	url,
	functions: [],
	source,
	...(sourceMapUrl !== undefined && { sourceMapUrl }),
});

/** Loads the map of `/js/app.js` on a website that isn't on this computer, as far as the loader knows. */
async function load(website: Website, source: string, sourceMapUrl?: string): Promise<string | undefined> {
	origin = await startOrigin(website);
	loader = new SourceMapLoader(testUpstream);
	return loader.load(createScript(`http://app.test:${origin.port}/js/app.js`, source, sourceMapUrl));
}

describe('findSourceMapUrl()', () => {
	it.each([
		['a()\n//# sourceMappingURL=app.js.map', 'app.js.map'],
		['a()\n/*# sourceMappingURL=app.css.map */', 'app.css.map'],
		['//# sourceMappingURL=first.map\n//# sourceMappingURL=last.map\n', 'last.map'],
		['a("# sourceMappingURL=x")', undefined],
		['a()', undefined],
	])('finds the address in %j', (source, expected) => {
		expect(findSourceMapUrl(source)).toBe(expected);
	});
});

describe('SourceMapLoader', () => {
	const COMMENT = 'a()\n//# sourceMappingURL=app.js.map';

	it('loads a map relative to its script', async () => {
		expect(await load({ '/js/app.js.map': { body: MAP } }, COMMENT)).toBe(MAP);
		expect(origin!.requestFor('/js/app.js.map')?.headers.cookie).toBeUndefined();
	});

	it('prefers the header', async () => {
		expect(await load({ '/maps/app.map': { body: MAP } }, COMMENT, '/maps/app.map')).toBe(MAP);
	});

	it('reads maps in the script', async () => {
		const url = `data:application/json;base64,${Buffer.from(MAP).toString('base64')}`;
		expect(await load({}, `a()\n//# sourceMappingURL=${url}`)).toBe(MAP);
	});

	it('decodes compressed maps, and follows redirects', async () => {
		const website: Website = {
			'/js/app.js.map': { status: 302, headers: { location: '/maps/1.map' }, body: '' },
			'/maps/1.map': { headers: { 'content-encoding': 'gzip' }, body: gzipSync(MAP) },
		};
		expect(await load(website, COMMENT)).toBe(MAP);
	});

	it('requests the map of the same script once', async () => {
		origin = await startOrigin({ '/js/app.js.map': { body: MAP } });
		loader = new SourceMapLoader(testUpstream);
		const script = createScript(`http://app.test:${origin.port}/js/app.js`, COMMENT);
		expect(await Promise.all([loader.load(script), loader.load(script)])).toEqual([MAP, MAP]);
		expect(origin.requests).toHaveLength(1);
	});

	it.each<[string, Website]>([
		['is missing', {}],
		['is a page with an error', { '/js/app.js.map': { body: '<!doctype html>Not found' } }],
		['is something else', { '/js/app.js.map': { body: '{"version":3}' } }],
		['has endless redirects', { '/js/app.js.map': { status: 302, headers: { location: 'app.js.map' }, body: '' } }],
	])('has no map if it %s', async (_, website) => {
		expect(await load(website, COMMENT)).toBeUndefined();
	});

	describe('for a website', () => {
		/** Finds websites on the internet, and everything else on this computer. */
		const lookup: LookupFunction = (host, options, callback) => {
			if (!host.endsWith('.example')) return testUpstream.lookup!(host, options, callback);
			const address = '93.184.216.34';
			if (options.all) callback(null, [{ address, family: 4 }]);
			else callback(null, address, 4);
		};

		it.each([
			'http://localhost:PORT/secret.map',
			'http://localhost.:PORT/secret.map',
			'http://127.0.0.1:PORT/secret.map',
			'http://0.0.0.0:PORT/secret.map',
			'http://[::ffff:127.0.0.1]:PORT/secret.map',
			// Anyone can give a name in their domain the address of this computer.
			'http://name.test:PORT/secret.map',
			'file:///etc/hosts',
		])('does not read %s', async (address) => {
			origin = await startOrigin({ '/secret.map': { body: MAP } });
			loader = new SourceMapLoader({ ...testUpstream, lookup });
			const source = `a()\n//# sourceMappingURL=${address.replace('PORT', String(origin.port))}`;
			expect(await loader.load(createScript('https://website.example/app.js', source))).toBeUndefined();
			expect(origin.requests).toEqual([]);
		});

		it('reads from this computer if the script came from there', async () => {
			origin = await startOrigin({ '/app.js.map': { body: MAP } });
			loader = new SourceMapLoader({ ...testUpstream, lookup });
			const source = `a()\n//# sourceMappingURL=http://localhost:${origin.port}/app.js.map`;
			for (const host of ['127.0.0.1', 'name.test']) {
				expect(await loader.load(createScript(`http://${host}:${origin.port}/app.js`, source))).toBe(MAP);
			}
		});

		it('does not follow a redirect to this computer, also behind the proxy of a company', async () => {
			origin = await startOrigin({
				'/app.js.map': (_, response) =>
					response.writeHead(302, { location: `http://127.0.0.1:${origin!.port}/secret.map` }).end(),
				'/secret.map': { body: MAP },
				'/public.js.map': { body: MAP },
			});
			loader = new SourceMapLoader({ lookup, env: { HTTP_PROXY: `http://localhost:${origin.port}` } });
			const load = (file: string): Promise<string | undefined> =>
				loader!.load(createScript('http://website.example/app.js', `a()\n//# sourceMappingURL=${file}`));
			expect(await load('/app.js.map')).toBeUndefined();
			expect(await load('/public.js.map')).toBe(MAP);
			expect(origin.requests.map(({ url }) => url)).toEqual([
				'http://website.example/app.js.map',
				'http://website.example/public.js.map',
			]);
		});
	});
});
