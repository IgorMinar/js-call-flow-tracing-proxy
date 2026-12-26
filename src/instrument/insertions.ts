/**
 * Every text that the instrumenter inserts, with `#` in place of a function id, and `@` in place of the name of a
 * variable. `strip()` is built from the same list, so the two can't disagree.
 *
 * Each text must be recognizable on its own, whatever the original code around it looks like. That's why texts that do
 * the same thing differ in small ways: `const`, `let` and `var`, extra semicolons, `__ft` comments, and a last
 * argument that the hooks ignore. A text must not be equal to another text followed by code that an application can
 * contain. For example, the start of a module can't be `const __ft=__ftE(#);`, because a module that starts with
 * `try{` would then look like a function body.
 */

/** Texts at the start of a body. After a directive such as `'use strict'`, they get a semicolon in front. */
export const PROLOGUES = {
	functionBody: 'const __ft=__ftE(#);try{',
	asyncFunctionBody: 'const __ft=__ftA(#);try{',
	/** For bodies that can't be wrapped in `try`. */
	disposableBody: 'using __ft=__ftU(#);',
	disposableAsyncBody: 'using __ft=__ftUA(#);',
	/** In a shadow tree, browsers only give the event to the handler itself, and not to `window.event`. */
	handlerBody: 'const __ft=__ftE(#,null,arguments[0]);try{',
	disposableHandlerBody: 'using __ft=__ftU(#,null,arguments[0]);',
	emptyBody: '__ftN(#);',
	script: '__ftS(#);',
	/** Also for the code of an `eval()`. */
	module: 'const __ft=__ftE(#);/*__ft*/',
	asyncModule: 'const __ft=__ftA(#);/*__ft*/',
} as const;

export const TEXTS = {
	functionBodyEnd: '}finally{__ftX(__ft)}',
	scriptEnd: ';/*__ft*/__ftZ(#);',
	moduleEnd: ';/*__ft*/__ftX(__ft);',
	/** These start a new line, because the code can end with a `//` comment. */
	handlerBodyEnd: '\n}finally{__ftX(__ft);/*__ft*/}',
	scriptEndOnNewLine: '\n;__ftZ(#);',
	moduleEndOnNewLine: '\n;__ftX(__ft);',
	/** A declaration has no completion value, so `eval()` still returns the value of the application's last statement. */
	evalEnd: '\n;const __ftz=__ftX(__ft);',

	/** `x => x + 1` */
	arrowBody: '{let __ft=__ftE(#);try{return ',
	asyncArrowBody: '{let __ft=__ftA(#);try{return ',
	arrowBodyEnd: '}finally{__ftX(__ft);}}',

	/** The initial value of a class field, or the default value of a parameter. */
	initializer: '(()=>{var __ft=__ftE(#);try{return ',
	initializerEnd: '}finally{__ftX(__ft);;}})()',

	/** Around `await x`, `yield x` and `yield* x`. */
	resume: '__ftR(__ft,',
	/** Around the operand of the first two. */
	suspend: '__ftY(__ft,',
	/** Around the operand of `yield*`. */
	delegate: '__ftD(__ft,',
	/** Closes `resume`, and the one around the operand. */
	suspendEnd: ',__ft))',
	/** The missing operand of `yield`. Also closes `resume`. */
	suspendWithoutOperand: '/*__ft*/__ftY(__ft,void __ft,__ft))',
	/** Closes `suspend` around the operand of `return` in an async generator, which waits for it like `await`. */
	suspendForReturnEnd: ',__ftY)',

	/** Around a statement that can end with the activation away from the stack, also with `break`, `continue` or an error. */
	restoreAfter: '{/*__ft*/try{',
	restoreAfterEnd: '}finally{__ftC(__ft);/*__ft*/}}',

	forAwaitIterable: '__ftW(__ft,',
	forAwaitIterableEnd: ',__ftW)',
	/** Around the iterable of a `for...of` loop or an array pattern that waits between the steps of the iteration. */
	slowIterable: '__ftO(__ft,',
	slowIterableEnd: ',__ftO)',
	/** After the last `await using` of a block, or its last `using`, which can end without a semicolon. */
	suspendAtEnd: ';using __ftd=__ftUY(__ft);',
	restoreAtEnd: ';using __ftd=__ftUC(__ft);',
	/** Around the body of a loop that waits before each iteration. */
	restoreBefore: '{/*__ft*/__ftC(__ft);',
	restoreBeforeEnd: '/*__ft*/}',

	/** At the start of a `finally` block, where control arrives after frames were left without their exit. */
	restore: '__ftC(__ft);',
	/** At the start of a `catch` block. */
	caught: '__ftK(__ft,@);',
	/** For `catch {`, which has no variable. */
	caughtVariable: '(__fte)',
	/** For `catch ({ message }) {`, which has no variable for the error itself. */
	caughtPattern: '__ftK(__ft);',

	/** Around the first argument of `eval()`. */
	evalCode: '__ftV(eval,',
	evalCodeEnd: ',__ftV)',
	/** Around `eval` where its value is read, as in `const run = eval`. */
	evalName: '__ftQ(0,',
	evalNameEnd: ',__ftQ)',
	/** Around the object that `eval` is read from, as in `window.eval(code)`. */
	evalOwner: '__ftG(0,',
	evalOwnerEnd: ',__ftG)',

	/** Around the URL in `import(url)`. */
	importUrl: '__ftI(0,',
	importUrlEnd: ',__ftI)',

	/** Around returned expressions, with the `values` option. */
	returnValue: '__ftP(__ft,',
	returnValueEnd: ',__ftP)',
	/** Around an expression whose value is recorded, with the `focus` option. `#` is the number of the probe. */
	probe: '__ftT(#,',
	probeEnd: ',__ftT)',
	/** Around an expression that only decides about a call: the function in `f(x)`, or the object in `a.b?.c`. */
	look: '__ftL(#,',
	lookEnd: ',__ftL)',
	/** Around the object in `a.b(x)`. The hook sees which function the code gets from it. */
	method: '__ftM(#,',
	methodEnd: ',__ftM)',
	/** At the start of a function with probes, so that the steps of a loop are counted for each call. */
	probedCall: '__ftTC(__ft);',
	/** The same for `x => x + 1`. */
	probedArrow: '(__ftTC(__ft),',
	probedArrowEnd: '/*__ftTC*/)',
	/** Around `a, b`, which would otherwise become two arguments of the hook around it. */
	sequence: '(/*__ft*/',
	sequenceEnd: '/*__ft*/)',

	/** Replaces a semicolon that the engine would have added itself. */
	semicolon: '/*__ft*/;',

	/** Between a keyword and a hook, where the original had none: `yield/re/`. */
	separator: '/*__ft*/',
} as const;

/**
 * The functions that instrumented code calls. A realm without the runtime gets others with these names, which return
 * their second argument. So a hook that takes a value has to take it there.
 */
export function hookNames(): string[] {
	const texts = [...Object.values(PROLOGUES), ...Object.values(TEXTS)];
	return [...new Set(texts.flatMap((text) => text.match(/__ft[A-Z]+/g) ?? []))];
}

/** What `prependToScript()` in `src/proxy/page-scripts.ts` puts in front of a whole script. */
export const GUARD = {
	/** Only when the script starts with this directive, too. */
	directive: '"use strict";',
	start: 'globalThis.__ftE||(g=>{',
	end: '/*__ftGuard*/',
	/** Turns a hashbang into another comment. */
	beforeHashbang: '//__ft',
	/** A `-->` comment only works at the start of a line. */
	beforeHtmlComment: '\n',
} as const;

export function withId(text: string, id: number): string {
	return text.replace('#', String(id));
}

export function withName(text: string, name: string): string {
	return text.replace('@', () => name);
}

const escape = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

const GUARD_PATTERN =
	`(?:${escape(GUARD.directive)})?${escape(GUARD.start)}[^]*?${escape(GUARD.end)}` +
	`(?:${escape(GUARD.beforeHashbang)}(?=#!)|${GUARD.beforeHtmlComment}(?=\\s*-->))?`;

/** Finds everything that `instrument()` and `prependToScript()` inserted. */
export const INSERTIONS: RegExp = new RegExp(
	[
		...Object.values(PROLOGUES).map((text) => ({ text, prefix: ';?' })),
		...Object.values(TEXTS).map((text) => ({ text, prefix: '' })),
	]
		// Longest first, because some texts start with a shorter one.
		.sort((a, b) => b.text.length - a.text.length)
		// `a__ftN(1);` is a name of the application.
		.map(({ text, prefix }) => prefix + (text.startsWith('_') ? '\\b' : '') + escape(text))
		.map((pattern) => pattern.replace('#', '\\d+').replace('@', '[\\w$]+'))
		.concat(GUARD_PATTERN)
		.join('|'),
	'g',
);
