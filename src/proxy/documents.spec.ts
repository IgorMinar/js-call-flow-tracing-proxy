import { expect, test } from 'vitest';
import { DocumentRecord, DocumentRegistry, ScriptHints } from './documents.ts';

const URL_A = 'https://app.test/a.js';

test('a script element knows better than a preload link, in any order', () => {
	const hints = new ScriptHints();
	hints.addPreload(URL_A, { integrity: 'sha256-a', charset: 'koi8-r' });
	hints.addScript(URL_A, { kind: 'script', integrity: 'sha256-b' });
	hints.addPreload(URL_A, { integrity: 'sha256-c' });
	expect(hints.get(URL_A)).toEqual({ kind: 'script', integrity: 'sha256-b', charset: 'koi8-r' });
});

test('a script can be loaded as both kinds, in any order', () => {
	const hints = new ScriptHints();
	hints.addScript(URL_A, { kind: 'script' });
	hints.addScript(URL_A, { kind: 'module' });
	hints.addScript(URL_A, { kind: 'script' });
	expect(hints.get(URL_A)).toEqual({ kind: 'both' });
	const [other, preloaded] = ['https://app.test/b.js', 'https://app.test/c.js'];
	for (const add of ['addPreload', 'addScript'] as const) {
		hints[add](other, { kind: add === 'addPreload' ? 'module' : 'script' });
		hints[add](preloaded, { kind: add === 'addPreload' ? 'script' : 'module' });
	}
	expect([hints.get(other), hints.get(preloaded)]).toEqual([{ kind: 'both' }, { kind: 'both' }]);
});

function createRegistry() {
	const registry = new DocumentRegistry();
	const [first, second] = [new DocumentRecord('1'), new DocumentRecord('2')];
	registry.addDocument('https://app.test/1', first);
	registry.addDocument('https://app.test/2', second);
	first.scripts.addScript(URL_A, { kind: 'script' });
	second.scripts.addScript(URL_A, { kind: 'module' });
	return registry;
}

test('hints belong to the document that requests the script', () => {
	const registry = createRegistry();
	expect(registry.hintsFor(URL_A, 'https://app.test/2')).toEqual([{ kind: 'module' }]);
	expect(registry.hintsFor('https://app.test/other.js', 'https://app.test/2')).toEqual([]);
});

test('without a known document, the hints of all documents count', () => {
	const registry = createRegistry();
	registry.detachedScripts.addScript(URL_A, { charset: 'koi8-r' });
	expect(registry.hintsFor(URL_A, undefined)).toEqual([{ kind: 'script' }, { kind: 'module' }, { charset: 'koi8-r' }]);
});

test('scripts of a fragment can be requested by any document', () => {
	const registry = createRegistry();
	registry.detachedScripts.addScript('https://app.test/fragment.js', { kind: 'module' });
	expect(registry.hintsFor('https://app.test/fragment.js', 'https://app.test/1')).toEqual([{ kind: 'module' }]);
});

test('hints follow redirects', () => {
	const registry = createRegistry();
	registry.followRedirect(URL_A, 'https://cdn.test/a.js', 'https://app.test/1');
	expect(registry.hintsFor('https://cdn.test/a.js', 'https://app.test/1')).toEqual([{ kind: 'script' }]);
	expect(registry.hintsFor('https://cdn.test/a.js', 'https://app.test/2')).toEqual([]);
});
