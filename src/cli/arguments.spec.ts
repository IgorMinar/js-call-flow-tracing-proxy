import { describe, expect, it } from 'vitest';
import { formatCommandHelp, parseArguments, UsageError, type CommandDefinition } from './arguments.ts';

const command: CommandDefinition = {
	name: 'copy',
	parameters: ['<from>', '[to]'],
	summary: 'Copy something.',
	options: [
		{ name: 'times', value: '<n>', description: 'How often.' },
		{ name: 'skip', value: '<pattern>', isRepeatable: true, description: 'What to leave out.' },
		{ name: 'quiet', description: 'Print nothing.' },
	],
	examples: ['copy a b'],
};

describe('parseArguments()', () => {
	it('reads options in all usual forms, anywhere', () => {
		const args = parseArguments(command, ['--quiet', 'a', '--times', '3', '--skip=x=y', 'b', '--skip', 'z']);
		expect(args.positionals).toEqual(['a', 'b']);
		expect(args.has('quiet')).toBe(true);
		expect(args.getNumber('times', { min: 1 })).toBe(3);
		expect(args.getAll('skip')).toEqual(['x=y', 'z']);
	});

	it('takes everything after -- as it is', () => {
		expect(parseArguments(command, ['--quiet', '--', '--times', '-x']).positionals).toEqual(['--times', '-x']);
	});

	it('returns nothing for options that are not there', () => {
		const args = parseArguments(command, ['a']);
		expect([args.has('quiet'), args.get('times'), args.getNumber('times', { min: 1 })]).toEqual([
			false,
			undefined,
			undefined,
		]);
		expect(args.getAll('skip')).toEqual([]);
	});

	it.each([
		[[], 'copy needs <from>'],
		[['a', 'b', 'c'], "copy doesn't know what to do with c"],
		[['a', '--time=3'], 'copy has no option --time'],
		[['a', '-q'], 'copy has no option -q'],
		[['a', '--times'], '--times needs a value: --times <n>'],
		[['a', '--times', '--quiet'], '--times needs a value: --times <n>'],
		[['a', '--times='], '--times needs a value: --times <n>'],
		[['a', '--times=1', '--times=2'], '--times can only be given once'],
		[['a', '--quiet=yes'], "--quiet doesn't take a value"],
	])('rejects %j', (args, message) => {
		expect(() => parseArguments(command, args)).toThrow(new UsageError(message));
	});

	it.each(['0', '-1', '1.5', 'x', '11'])('rejects the number %j', (value) => {
		const args = parseArguments(command, ['a', `--times=${value}`]);
		expect(() => args.getNumber('times', { min: 1, max: 10 })).toThrow('--times needs a whole number from 1 to 10');
	});

	it('only accepts the choices of an option', () => {
		const args = parseArguments(command, ['a', '--times', 'once']);
		expect(args.getChoice('times', ['once', 'twice'])).toBe('once');
		expect(() => args.getChoice('times', ['never', 'twice'])).toThrow("It's one of: never, twice");
	});
});

it('describes a command', () => {
	expect(formatCommandHelp('tool', command, 100)).toBe(`Copy something.

Usage: tool copy <from> [to] [options]

Options:
  --times <n>       How often.
  --skip <pattern>  What to leave out.
  --quiet           Print nothing.
  --help            Show this help.

Examples:
  tool copy a b
`);
});
