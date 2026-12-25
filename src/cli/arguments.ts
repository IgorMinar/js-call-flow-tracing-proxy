/** A small parser for command lines. The same definitions make the help. */

export interface OptionDefinition {
	/** Without the dashes. */
	name: string;
	/** What the value is, for example `<file>`. An option without it is a switch. */
	value?: string;
	/** Several values are allowed, each with its own `--name`. */
	isRepeatable?: boolean;
	description: string;
}

export interface CommandDefinition {
	name: string;
	/** For example `['<url>']`. The ones in square brackets can be left out. */
	parameters: readonly string[];
	/** One sentence. */
	summary: string;
	/** More sentences, only for the help of this command. */
	details?: string;
	options: readonly OptionDefinition[];
	/** Without the name of the tool. */
	examples: readonly string[];
}

/** Something that the user should write in another way. */
export class UsageError extends Error {}

const HELP: OptionDefinition = { name: 'help', description: 'Show this help.' };
/** Texts are never narrower than this, even if the terminal is. */
const MIN_TEXT_WIDTH = 20;

/** The arguments of a command. */
export class ParsedArguments {
	readonly positionals: readonly string[];
	readonly #options: ReadonlyMap<string, readonly string[]>;

	constructor(positionals: readonly string[], options: ReadonlyMap<string, readonly string[]>) {
		this.positionals = positionals;
		this.#options = options;
	}

	has(name: string): boolean {
		return this.#options.has(name);
	}

	get(name: string): string | undefined {
		return this.#options.get(name)?.[0];
	}

	getAll(name: string): readonly string[] {
		return this.#options.get(name) ?? [];
	}

	/** Returns one of the allowed values. */
	getChoice<Choice extends string>(name: string, choices: readonly Choice[]): Choice | undefined {
		const value = this.get(name);
		const choice = choices.find((candidate) => candidate === value);
		if (value !== undefined && choice === undefined) {
			throw new UsageError(`--${name} can't be ${JSON.stringify(value)}. It's one of: ${choices.join(', ')}`);
		}
		return choice;
	}

	/** Returns a whole number. */
	getNumber(name: string, { min, max = Infinity }: { min: number; max?: number }): number | undefined {
		const value = this.get(name);
		if (value === undefined) return undefined;
		const number = /^\d+$/.test(value) ? Number(value) : NaN;
		if (number >= min && number <= max) return number;
		const range = max === Infinity ? `of at least ${min}` : `from ${min} to ${max}`;
		throw new UsageError(`--${name} needs a whole number ${range}, not ${JSON.stringify(value)}`);
	}
}

/**
 * Parses the arguments after the name of the command. It accepts `--name value`, `--name=value`, and `--` before
 * arguments that start with a dash.
 *
 * ```ts
 * const args = parseArguments(command, ['http://localhost:3000', '--runs', '5']);
 * args.positionals; // ['http://localhost:3000']
 * args.getNumber('runs', { min: 1 }); // 5
 * ```
 */
export function parseArguments(command: CommandDefinition, args: readonly string[]): ParsedArguments {
	const positionals: string[] = [];
	const options = new Map<string, string[]>();
	const rest = [...args];
	for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
		if (arg === '--') {
			positionals.push(...rest.splice(0));
		} else if (arg.startsWith('-') && arg !== '-') {
			const [, name = '', inlineValue] = /^--([^=]+)(?:=(.*))?$/s.exec(arg) ?? [];
			const option = command.options.find((candidate) => candidate.name === name);
			if (!option) throw new UsageError(`${command.name} has no option ${arg.replace(/=.*/s, '')}`);
			const values = options.get(name) ?? [];
			if (values.length > 0 && !option.isRepeatable) throw new UsageError(`--${name} can only be given once`);
			options.set(name, [...values, readValue(option, inlineValue, rest)]);
		} else {
			positionals.push(arg);
		}
	}

	const required = command.parameters.filter((parameter) => !parameter.startsWith('['));
	if (positionals.length < required.length) {
		throw new UsageError(`${command.name} needs ${required.slice(positionals.length).join(' and ')}`);
	}
	const surplus = positionals[command.parameters.length];
	if (surplus !== undefined) throw new UsageError(`${command.name} doesn't know what to do with ${surplus}`);
	return new ParsedArguments(positionals, options);
}

function readValue({ name, value }: OptionDefinition, inlineValue: string | undefined, rest: string[]): string {
	if (value === undefined) {
		if (inlineValue !== undefined) throw new UsageError(`--${name} doesn't take a value`);
		return '';
	}
	// `--html --json` is a forgotten file name. A value that starts with a dash needs `--html=--json`.
	const isMissing = inlineValue === undefined && (rest[0] === undefined || rest[0].startsWith('--'));
	const result = isMissing ? undefined : (inlineValue ?? rest.shift());
	if (!result) throw new UsageError(`--${name} needs a value: --${name} ${value}`);
	return result;
}

/** The help of one command, in lines of at most `width` characters. Only commands can be longer. */
export function formatCommandHelp(tool: string, command: CommandDefinition, width: number): string {
	const { name, parameters, summary, details, options, examples } = command;
	return [
		...wrap(summary, width),
		...(details ? ['', ...wrap(details, width)] : []),
		'',
		`Usage: ${[tool, name, ...parameters].join(' ')} [options]`,
		'',
		'Options:',
		...formatTable(
			[...options, HELP].map((option) => [optionUsage(option), option.description]),
			width,
		),
		'',
		'Examples:',
		...examples.map((example) => `  ${tool} ${example}`),
		'',
	].join('\n');
}

function optionUsage({ name, value }: OptionDefinition): string {
	return value === undefined ? `--${name}` : `--${name} ${value}`;
}

/** Formats two columns. Long texts in the second one continue below. */
export function formatTable(rows: readonly (readonly [string, string])[], width: number): string[] {
	const indentation = Math.max(...rows.map(([first]) => first.length)) + 4;
	return rows.flatMap(([first, second]) =>
		wrap(second, Math.max(width - indentation, MIN_TEXT_WIDTH)).map(
			(line, index) => `  ${(index === 0 ? first : '').padEnd(indentation - 2)}${line}`,
		),
	);
}

/** Splits a text into lines. */
export function wrap(text: string, width: number): string[] {
	const lines = [''];
	for (const word of text.split(' ')) {
		const line = lines.at(-1)!;
		if (line === '') lines[lines.length - 1] = word;
		else if (line.length + word.length < width) lines[lines.length - 1] = `${line} ${word}`;
		else lines.push(word);
	}
	return lines;
}
