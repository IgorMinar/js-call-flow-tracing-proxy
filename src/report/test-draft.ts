/** Turns an expression that has another value in one version into the start of a test for testharness.js. */

/** An expression with the values that it had in all recordings of each version. */
export interface ObservedExpression {
	/** Offsets from the start of the function. */
	start: number;
	end: number;
	/** When it was first evaluated, compared to the others. */
	order: number;
	a: string[];
	b: string[];
	/** The values that all recordings of one version have, and none of the other. */
	onlyInA: string[];
	onlyInB: string[];
}

interface Surroundings {
	/** The observed expressions inside of it. */
	inputs: readonly ObservedExpression[];
	/** The text of the script. */
	source: string;
	functionStart: number;
}

/**
 * Writes a test that passes in A and fails in B, as far as the values tell. It replaces the variables of the expression
 * with code that gets the same value.
 *
 * @returns Undefined if there is something in the expression that a test can't get, such as an object of the application.
 */
export function draftTest(
	expression: ObservedExpression & { text: string },
	{ inputs, source, functionStart }: Surroundings,
): string | undefined {
	const elements = new Set<string>();
	let eventType: string | undefined;

	/** Code for a value, or undefined. */
	function codeFor(value: string): string | undefined {
		if (value === '#document') return 'document';
		if (value === 'window' || value === 'null' || value === 'undefined') return value;
		if (/^(?:true|false|-?\d[\w.+-]*|-?Infinity|NaN|"(?:[^"\\]|\\.)*")$/.test(value)) return value;
		const [, tag = '', id] = /^<([\w-]+)(?:#([\w-]+))?>$/.exec(value) ?? [];
		if (tag === 'html') return 'document.documentElement';
		if (tag === 'head' || tag === 'body') return `document.${tag}`;
		if (id !== undefined) {
			elements.add(`<${tag} id="${id}">`);
			return `document.getElementById(${JSON.stringify(id)})`;
		}
		const [, type] = /^([\w:.-]+) event$/.exec(value) ?? [];
		if (type === undefined || (eventType !== undefined && eventType !== type)) return undefined;
		eventType = type;
		return 'event';
	}

	function rebuild(outer: { start: number; end: number }): string | undefined {
		const inside = inputs.filter(
			(input) => outer.start <= input.start && input.end <= outer.end && !isSameRange(input, outer),
		);
		const direct = inside
			.filter((input) => !inside.some((other) => !isSameRange(other, input) && contains(other, input)))
			.sort((x, y) => x.start - y.start);
		let code = '';
		let own = '';
		let position = outer.start;
		const textUntil = (end: number): string => source.slice(functionStart + position, functionStart + end);
		for (const input of direct) {
			const value = input.a.find((candidate) => input.b.includes(candidate));
			const replacement = (value === undefined ? undefined : codeFor(value)) ?? rebuild(input);
			if (replacement === undefined) return undefined;
			code += textUntil(input.start) + replacement;
			own += `${textUntil(input.start)} `;
			position = input.end;
		}
		code += textUntil(outer.end);
		own += textUntil(outer.end);
		// A variable without a known value, and code with variables of its own.
		if (/^\s*[\p{ID_Continue}$]+\s*$/u.test(own) || /=>|[{}`]|\bfunction\b/.test(own)) return undefined;
		const [, callee] = /^\s*(?:new\s+)?([\p{ID_Continue}$]+)\s*[(.]/u.exec(own) ?? [];
		return callee !== undefined && callee !== 'await' && isDeclared(callee, source) ? undefined : code;
	}

	const code = rebuild(expression);
	if (code === undefined) return undefined;
	const [expected = expression.a[0]!] = expression.onlyInA;
	const [actual = expression.b[0]!] = expression.onlyInB;
	const expectedCode = codeFor(expected);
	const type = eventType;
	const actualCode = codeFor(actual);
	if (expectedCode === undefined && /^<[\w-]+>$/.test(expected)) elements.add(`a ${expected}`);
	const lengthOf = (value: string): string | undefined => /^\w+\((\d+)\)$/.exec(value)?.[1];
	const length = lengthOf(expected);
	let assertion: string;
	if (expectedCode !== undefined) assertion = `assert_equals(${code}, ${expectedCode});`;
	else if (length !== undefined && length !== lengthOf(actual)) assertion = `assert_equals(${code}.length, ${length});`;
	else if (actualCode !== undefined && actualCode !== 'event') assertion = `assert_not_equals(${code}, ${actualCode});`;
	else return undefined;

	const comments = [
		`// A: ${oneLine(expected)}, B: ${oneLine(actual)}`,
		...[...elements].map((element) => `// The page needs ${element}`),
	];
	const title = quote(oneLine(code));
	const isAsync = /\bawait\b/.test(code);
	const lines =
		type === undefined
			? [
					isAsync ? 'promise_test(async () => {' : 'test(() => {',
					...[...comments, assertion].map((line) => `\t${line}`),
					`}, ${title});`,
				]
			: [
					'async_test((t) => {',
					...comments.map((line) => `\t${line}`),
					"\t// Listen where the application does, and cause the event if the browser doesn't.",
					`\tdocument.addEventListener(${JSON.stringify(type)}, t.step_func_done((event) => {`,
					`\t\t${assertion}`,
					'\t}));',
					`}, ${title});`,
				];
	return lines.join('\n');
}

/** Writes a test that times out in the version whose listener came too late. */
export function draftListenerTest({ in: version, event }: { in: 'a' | 'b'; event: string }): string {
	const target = event === 'DOMContentLoaded' ? 'document' : 'window';
	const other = version === 'a' ? 'B' : 'A';
	return [
		'async_test((t) => {',
		`\t// ${other}: the listener runs, ${version.toUpperCase()}: ${event} has already happened`,
		'\t// Run this in a script that the page loads in the same way as the script of the application.',
		`\t${target}.addEventListener('${event}', t.step_func_done());`,
		`}, '${event} happens after the script has run');`,
	].join('\n');
}

function isSameRange(x: { start: number; end: number }, y: { start: number; end: number }): boolean {
	return x.start === y.start && x.end === y.end;
}

function contains(outer: ObservedExpression, inner: ObservedExpression): boolean {
	return outer.start <= inner.start && inner.end <= outer.end;
}

/** Whether a script probably has a variable with this name. Otherwise it's a global one. */
function isDeclared(name: string, source: string): boolean {
	const escaped = name.replaceAll('$', '\\$');
	const pattern = `(?:\\b(?:function\\*?|class|let|const|var|import|as)\\s+|[,{(]\\s*)${escaped}(?![\\p{ID_Continue}$])\\s*(?:[=,;)}(]|from\\b|extends\\b|in\\b|of\\b)`;
	return new RegExp(pattern, 'u').test(source);
}

/** Texts in code often have double quotes. */
function quote(text: string): string {
	return /['\\]/.test(text) ? JSON.stringify(text) : `'${text}'`;
}

function oneLine(text: string): string {
	return text.replaceAll(/\s+/g, ' ');
}
