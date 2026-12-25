import { describe, expect, it } from 'vitest';
import { writeTrace } from './testing/written-recording.ts';
import { checkRecordingInfo, checkScripts } from './validation.ts';

const { info, scripts } = writeTrace('T script 0 0 1 0', '>app.js', '>load', '<', '<', '.');
const [script] = scripts;
const [topLevel] = script!.functions;

describe('checkRecordingInfo()', () => {
	it('accepts what the recorder writes', () => {
		expect(() => checkRecordingInfo(info)).not.toThrow();
		expect(() => checkRecordingInfo({ ...info, browser: 'firefox 1', scenarioError: 'x' })).not.toThrow();
	});

	it.each([
		[null, 'unsupported version'],
		[{ version: 2 }, 'unsupported version'],
		[{ ...info, label: 1 }, 'label should be a string'],
		[{ ...info, agents: [null] }, 'agents[0] should be an object'],
		[{ ...info, agents: [{ ...info.agents[0], url: {} }] }, 'agents[0].url should be a string'],
		[{ ...info, options: undefined }, 'options should be an object'],
		[{ ...info, warnings: 'none' }, 'warnings should be a list'],
	])('names what is wrong in %j', (value, message) => {
		expect(() => checkRecordingInfo(value)).toThrow(message);
	});
});

describe('checkScripts()', () => {
	it('accepts what the recorder writes', () => {
		expect(() => checkScripts(scripts)).not.toThrow();
	});

	it.each([
		[{}, 'The content should be a list'],
		[[{ ...script, functions: [null] }], '[0].functions[0] should be an object'],
		[[{ ...script, baseId: -1 }], '[0].baseId should be a positive integer or zero'],
		[[{ ...script, functions: [{ ...topLevel, index: 1 }] }], '[0].functions[0].index should be 0'],
		// It would be its own enclosing function.
		[[{ ...script, functions: [{ ...topLevel, parent: 0 }] }], '[0].functions[0].parent should be the index'],
	])('names what is wrong in %j', (value, message) => {
		expect(() => checkScripts(value)).toThrow(message);
	});
});
