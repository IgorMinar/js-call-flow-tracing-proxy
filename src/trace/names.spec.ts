// cspell:ignore QWERTYUI

import { describe, expect, it } from 'vitest';
import { causeName, functionName, printable, printableLines, scriptName, withoutVersion } from './names.ts';
import type { FunctionRecord, ScriptRecord } from './types.ts';

function createFunction(index: number, parent: number, kind: FunctionRecord['kind'], name = ''): FunctionRecord {
	const position = { start: 0, end: 0, line: 1, column: 1 };
	return { index, parent, kind, name, ...position, arity: 0, textHash: '', shapeHash: '' };
}

function createScript(script: Partial<ScriptRecord>): ScriptRecord {
	return { id: 0, baseId: 0, hash: '', kind: 'script', url: 'https://example.com/app.js', functions: [], ...script };
}

describe('withoutVersion()', () => {
	it.each([
		['https://example.com/assets/main-4f3a9c21.js?v=2#top', '/assets/main-*.js'],
		['http://localhost:4173/main.js', '/main.js'],
		['https://example.com/assets/help-yMaNUmvt.js', '/assets/help-*.js'],
		['https://example.com/assets/help-CBwtt1O_.js', '/assets/help-*.js'],
		['https://example.com/assets/help-B-x_dKqL.js.map', '/assets/help-*.js.map'],
		['https://example.com/assets/QWERTYUI.js', '/assets/QWERTYUI.js'],
		['https://example.com/feedback-component.js', '/feedback-component.js'],
		['https://example.com/user-Settings.js', '/user-Settings.js'],
		['https://example.com/assets/useStore.js', '/assets/useStore.js'],
		['blob:http://localhost:4173/550e8400-e29b-41d4-a716-446655440000', 'blob:*'],
		['data:text/javascript,postMessage(1)', 'data:*'],
	])('turns %s into %s', (url, expected) => {
		expect(withoutVersion(url)).toBe(expected);
	});
});

describe('scriptName()', () => {
	it('says what kind of code it is', () => {
		expect(scriptName(createScript({}))).toBe('app.js');
		expect(scriptName(createScript({ url: 'https://example.com/', inline: { line: 3, column: 1 } }))).toBe(
			'inline in /',
		);
		expect(scriptName(createScript({ kind: 'eval' }))).toBe('eval in app.js');
		expect(scriptName(createScript({ url: 'blob:https://example.com/1' }))).toBe('blob:*');
	});
});

describe('functionName()', () => {
	it('describes functions without a name by their place', () => {
		const functions = [
			createFunction(0, -1, 'toplevel'),
			createFunction(1, 0, 'function', 'loadUser'),
			createFunction(2, 1, 'arrow'),
			createFunction(3, 1, 'arrow'),
			createFunction(4, 3, 'function'),
			createFunction(5, 0, 'arrow'),
		];
		const script = createScript({ functions });
		expect(functions.map((fn) => functionName(script, fn))).toEqual([
			'(top level)',
			'loadUser',
			'loadUser > arrow fn 1',
			'loadUser > arrow fn 2',
			'loadUser > arrow fn 2 > function 1',
			'arrow fn 1',
		]);
	});
});

it('describes causes', () => {
	expect(causeName('event:click button#buy')).toBe('click event on button#buy');
	expect(causeName('event:load')).toBe('load event');
	expect(causeName('timeout')).toBe('timeout');
});

it('makes control characters visible', () => {
	expect(printable('a\u001B[2Jb\u202Ec')).toBe('a\uFFFD[2Jb\uFFFDc');
	expect(printableLines('a\u001B[2J\nb')).toBe('a\uFFFD[2J\nb');
});
