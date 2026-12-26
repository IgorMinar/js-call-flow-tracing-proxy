import type { FunctionKind, FunctionRecord, ScriptKind } from '../trace/types.ts';
import { findEvalUses, type EvalUses } from './eval-uses.ts';
import { PROLOGUES, TEXTS, withId, withName } from './insertions.ts';
import type { OffsetTable } from './offsets.ts';
import { findProbes, type FoundProbe } from './probes.ts';
import { setPositions, setShapeHashes, setTextHashes } from './records.ts';
import { isInstrumented } from './strip.ts';
import {
	boundNames,
	forEachChild,
	isDirectEval,
	isFunction,
	skipTrivia,
	withoutParentheses,
	type Node,
} from './syntax.ts';

export interface InstrumentOptions {
	/**
	 * What the source is. It must match how it was parsed.
	 *
	 * - `script`, `module`: a file or an inline script
	 * - `eval`: code for `eval()` or a string timer
	 * - `function`: the text of one function, for `new Function()`. It can be in parentheses.
	 * - `handler`: the value of an attribute such as `onclick`
	 */
	kind: ScriptKind;
	/** The id of the first function. The id of `functions[n]` is `baseId + n`. */
	baseId: number;
	/** Pass return values to `__ftP()`. */
	values?: boolean | undefined;
	/** Also pass the values of expressions to `__ftT()` and similar hooks, in the functions with these text hashes. */
	focus?: readonly string[] | undefined;
}

/** An expression whose values are recorded. */
export interface Probe {
	/** Index of its function in `InstrumentedScript.functions`. */
	fn: number;
	/** Offsets in the original source. */
	start: number;
	end: number;
}

export interface InstrumentedScript {
	code: string;
	/** The script itself, and all functions in it. */
	functions: FunctionRecord[];
	/** For `toOriginalOffset()`. */
	offsets: OffsetTable;
	/** Why some of the calls in the script can't be recorded. */
	warnings: string[];
	/** Only with the `focus` option. The code has their indexes. */
	probes?: Probe[];
}

/** What `InstrumentedScript.warnings` says about `with`. */
const WITH_WARNING = "The functions inside of its `with` statements aren't recorded.";

/** Static imports with these URLs load a module that nothing can instrument on its way. */
const CODE_IN_URL = /^\s*(data|blob):/i;

/** In an inline script, any text after `</script` completes the tag, and `<script` can have the same effect. */
const TAG_AT_THE_END = /<\/?script$/i;

/** Without this, there's no need to look for uses of `eval`. */
const MENTIONS_EVAL = /\beval\b/;

/**
 * Adds trace calls to a script. It only inserts text, and never adds a line break inside the original code. So the code
 * keeps its line numbers, and `strip()` can undo it.
 *
 * It runs in Node.js and in browsers, and gives the same result for the syntax trees of all supported parsers.
 *
 * ```js
 * const source = 'function f() { g() }';
 * const { code } = instrument(source, parseWithMeriyah(source, 'script'), { kind: 'script', baseId: 100 });
 * // __ftS(100);function f() {const __ft=__ftE(101);try{ g() }finally{__ftX(__ft)}};/*__ft*\/__ftZ(100);
 * ```
 *
 * @param source The script's text.
 * @param program The script as an ESTree with `start` and `end` offsets, and nodes for parentheses.
 * @throws When the script already has trace calls, uses syntax that isn't supported, or ends with the start of a tag.
 */
export function instrument(source: string, program: Node, options: InstrumentOptions): InstrumentedScript {
	if (isInstrumented(source)) throw new Error('The script already contains trace calls');
	const { kind } = options;
	if ((kind === 'script' || kind === 'module') && TAG_AT_THE_END.test(source)) {
		throw new Error('The script ends with the start of a tag');
	}
	const script = new Instrumenter(source, options).run(program);
	const { focus } = options;
	// The hashes are only known afterwards, and few scripts have such a function.
	if (!focus || !script.functions.some(({ textHash }) => focus.includes(textHash))) return script;
	return new Instrumenter(source, options, script.functions).run(program);
}

/** Parameters of the functions that browsers create from handler attributes: `onclick`, `onerror`, and SVG handlers. */
const HANDLER_PARAMETERS = ['event', 'evt', 'source', 'lineno', 'colno', 'error'];

/** The function, script or initializer that the instrumenter is in. */
class Scope {
	/** Index of its FunctionRecord. */
	readonly index: number;
	readonly isAsync: boolean;
	readonly isGenerator: boolean;
	/** Whether the variable `__ft` holds this scope's token. */
	readonly hasToken: boolean;
	/** Function declarations at the top level of the body. */
	readonly topLevelFunctions: Set<Node> = new Set();
	/** Names that are declared with `var`, or by function declarations in nested blocks. */
	readonly varNames: Set<string> = new Set();
	hasDirectEval = false;
	/** Number of places where it waits or yields: `await`, `yield`, `for await`, `await using`, and some `return`s. */
	suspensions = 0;
	/** Insertions that a synchronous function can do without, if its token turns out to be an object for `using`. */
	readonly optionalInsertions: Insertion[] = [];

	constructor(index: number, { isAsync = false, isGenerator = false, hasToken = false } = {}) {
		this.index = index;
		this.isAsync = isAsync;
		this.isGenerator = isGenerator;
		this.hasToken = hasToken;
	}

	get canSuspend(): boolean {
		return this.isAsync || this.isGenerator;
	}
}

/** The statements of a body, and where text can be inserted around them. */
interface Body {
	statements: Node[];
	start: number;
	end: number;
	afterDirective: boolean;
}

interface Insertion {
	position: number;
	text: string;
}

const PROBE_TEXTS = {
	value: [TEXTS.probe, TEXTS.probeEnd],
	look: [TEXTS.look, TEXTS.lookEnd],
	method: [TEXTS.method, TEXTS.methodEnd],
} as const;

class Instrumenter {
	readonly #source: string;
	readonly #options: InstrumentOptions;
	readonly #functions: FunctionRecord[] = [];
	/** The syntax node of each function. */
	readonly #nodes: Node[] = [];
	/** Texts that belong to the code after them, outer before inner. */
	readonly #openings: Insertion[] = [];
	/** Texts that belong to the code before them, inner before outer. */
	readonly #closings: Insertion[] = [];
	readonly #warnings: Set<string> = new Set();
	#evalUses: EvalUses | undefined;
	/** Expressions whose value nothing uses. */
	readonly #unused = new Set<Node>();
	/** The functions, if they are already known, to find the ones that get probes. */
	readonly #knownFunctions: readonly FunctionRecord[] | undefined;
	readonly #probes: Probe[] = [];
	/** What to insert around a node for its probes, inner before outer. */
	readonly #hooks = new Map<Node, (FoundProbe & { index: number })[]>();

	constructor(source: string, options: InstrumentOptions, knownFunctions?: readonly FunctionRecord[]) {
		this.#source = source;
		this.#options = options;
		this.#knownFunctions = knownFunctions;
	}

	run(program: Node): InstrumentedScript {
		if (MENTIONS_EVAL.test(this.#source)) this.#evalUses = findEvalUses(program);
		this.#visitProgram(program);
		setPositions(this.#source, this.#functions);
		setTextHashes(this.#source, this.#functions);
		setShapeHashes(this.#source, this.#functions, this.#nodes);
		return {
			...this.#merge(),
			functions: this.#functions,
			warnings: [...this.#warnings],
			...(this.#knownFunctions && { probes: this.#probes }),
		};
	}

	#visitProgram(program: Node): void {
		const { kind } = this.#options;
		const index = this.#define(program, `(${kind})`, 'toplevel', -1);
		// Parsers disagree about white space and comments at the start and end.
		Object.assign(this.#functions[index]!, { start: 0, end: this.#source.length });

		const body = bodyOf(program.body, 0, this.#source.length);
		if (kind === 'function') return this.#visitStatements(body.statements, new Scope(index));
		if (body.statements.length === 0) return;
		// A hashbang or a `-->` comment only works at the start of a line, so nothing can be inserted before it.
		if (!body.afterDirective) body.start = body.statements[0]!.start;

		if (kind === 'handler') {
			const scope = new Scope(index, { hasToken: true });
			return this.#visitBody(body, scope, HANDLER_PARAMETERS, TEXTS.handlerBodyEnd);
		}

		if (kind === 'module') this.#checkImports(body.statements);
		const scope = new Scope(index, { isAsync: kind === 'module', hasToken: kind !== 'script' });
		const prologue = this.#open(body.start, '');
		this.#visitStatements(body.statements, scope);
		if (kind === 'script') {
			prologue.text = this.#prologue('script', body, scope);
			const end = this.#endsWithComment() ? TEXTS.scriptEndOnNewLine : TEXTS.scriptEnd;
			this.#close(body.end, withId(end, this.#id(scope)));
		} else {
			prologue.text = this.#prologue(scope.suspensions > 0 ? 'asyncModule' : 'module', body, scope);
			const moduleEnd = this.#endsWithComment() ? TEXTS.moduleEndOnNewLine : TEXTS.moduleEnd;
			this.#close(body.end, kind === 'module' ? moduleEnd : TEXTS.evalEnd);
		}
	}

	#checkImports(statements: Node[]): void {
		for (const { source, attributes } of statements) {
			const [, scheme] = CODE_IN_URL.exec(source?.value ?? '') ?? [];
			// Imports with a type load data, such as JSON.
			if (!scheme || attributes?.length > 0) continue;
			this.#warnings.add(`The module that it imports from a ${scheme.toLowerCase()}: URL isn't recorded.`);
		}
	}

	/**
	 * Whether code at the end of the last line could be part of a comment. Otherwise it can go there, so that a document
	 * keeps its line numbers after an inline script.
	 */
	#endsWithComment(): boolean {
		const source = this.#source;
		let start = source.length;
		while (start > 0 && !/[\n\r\u2028\u2029]/.test(source[start - 1]!)) start--;
		return /\/\/|<!--|-->|^#!/.test(source.slice(start));
	}

	#define(node: Node, name: string, kind: FunctionKind, parent: number, start: number = node.start): number {
		const index = this.#functions.length;
		const arity = isFunction(node) ? node.params.length : 0;
		const position = { start, end: node.end, line: 0, column: 0 };
		this.#functions.push({ index, name, kind, ...position, parent, arity, textHash: '', shapeHash: '' });
		this.#nodes.push(node);
		const { textHash } = this.#knownFunctions?.[index] ?? {};
		if (textHash !== undefined && this.#options.focus?.includes(textHash)) this.#addProbes(node, index);
		return index;
	}

	#hasProbes(index: number): boolean {
		return this.#probes.some(({ fn }) => fn === index);
	}

	#addProbes(fn: Node, index: number): void {
		for (const probe of findProbes(fn)) {
			const { node, hook, around } = probe;
			const hooks = this.#hooks.get(around) ?? [];
			// An initializer with its own frame is also a part of the function around it.
			if (hooks.some((known) => known.node === node && known.hook === hook)) continue;
			this.#hooks.set(around, [...hooks, { ...probe, index: this.#probes.length }]);
			this.#probes.push({ fn: index, start: node.start, end: node.end });
		}
	}

	#id(scope: Scope): number {
		return this.#options.baseId + scope.index;
	}

	#prologue(name: keyof typeof PROLOGUES, body: Body, scope: Scope): string {
		// A directive can end without a semicolon.
		return (body.afterDirective ? ';' : '') + withId(PROLOGUES[name], this.#id(scope));
	}

	#visitFunction(node: Node, index: number, name: string): void {
		const parameterScope = new Scope(index);
		for (const parameter of node.params) this.#visitParameter(parameter, parameterScope, name);

		const scope = new Scope(index, { isAsync: node.async, isGenerator: node.generator, hasToken: true });
		scope.hasDirectEval = parameterScope.hasDirectEval;
		const { body } = node;
		if (body.type === 'BlockStatement') {
			const parameterNames = node.params.flatMap((parameter: Node) => boundNames(parameter));
			this.#visitBody(bodyOf(body.body, body.start + 1, body.end - 1), scope, parameterNames, TEXTS.functionBodyEnd);
		} else {
			this.#open(body.start, withId(node.async ? TEXTS.asyncArrowBody : TEXTS.arrowBody, this.#id(scope)));
			const hasProbes = this.#hasProbes(index);
			if (hasProbes) this.#open(body.start, TEXTS.probedArrow);
			this.#visitReturnValue(body, scope);
			if (hasProbes) this.#close(body.end, TEXTS.probedArrowEnd);
			this.#close(body.end, TEXTS.arrowBodyEnd);
		}
	}

	/** Visits a list of statements that is a function body, and wraps it. */
	#visitBody(body: Body, scope: Scope, parameterNames: string[], end: string): void {
		const { statements } = body;
		if (statements.length === 0) {
			this.#open(body.start, this.#prologue('emptyBody', body, scope));
			return;
		}
		const functionNames = new Set<string>();
		let isRepeatedOrLabeled = false;
		for (const statement of statements) {
			const declaration = withoutLabels(statement);
			if (declaration.type !== 'FunctionDeclaration') continue;
			if (declaration !== statement || functionNames.has(declaration.id.name)) isRepeatedOrLabeled = true;
			functionNames.add(declaration.id.name);
			scope.topLevelFunctions.add(declaration);
		}

		// Which text is right is only known after the visit, but it has to come before the texts that the visit inserts.
		const prologue = this.#open(body.start, '');
		if (this.#hasProbes(scope.index)) this.#open(body.start, TEXTS.probedCall);
		this.#visitStatements(statements, scope);
		const isHandler = this.#options.kind === 'handler' && scope.index === 0;

		// Inside `try`, the declarations of the body are in a block. That would change the meaning of functions that share
		// a name with a variable or a parameter, or that `eval()` can see. And it would allow `let` to redeclare a
		// parameter, which has to stay an error.
		const needsFunctionScope =
			isRepeatedOrLabeled ||
			(scope.hasDirectEval && functionNames.size > 0) ||
			[...functionNames].some((name) => scope.varNames.has(name)) ||
			parameterNames.some((name) => functionNames.has(name)) ||
			(parameterNames.length > 0 && lexicalNames(statements).some((name) => parameterNames.includes(name)));

		if (needsFunctionScope && scope.canSuspend) {
			prologue.text = this.#prologue('disposableAsyncBody', body, scope);
		} else if (needsFunctionScope) {
			prologue.text = this.#prologue(isHandler ? 'disposableHandlerBody' : 'disposableBody', body, scope);
			for (const insertion of scope.optionalInsertions) insertion.text = '';
		} else {
			const name = isHandler ? 'handlerBody' : 'functionBody';
			prologue.text = this.#prologue(scope.canSuspend ? 'asyncFunctionBody' : name, body, scope);
			this.#close(body.end, end);
		}
	}

	/** Visits an expression whose value is returned. */
	#visitReturnValue(expression: Node, scope: Scope): void {
		// `return` in an async generator waits for its operand.
		const suspends = scope.isAsync && scope.isGenerator;
		if (suspends) {
			scope.suspensions++;
			this.#open(expression.start, TEXTS.suspend);
		}
		const { values } = this.#options;
		if (values) scope.optionalInsertions.push(this.#open(expression.start, TEXTS.returnValue));
		const needsParentheses = expression.type === 'SequenceExpression' && (suspends || values);
		if (needsParentheses) this.#open(expression.start, TEXTS.sequence);
		this.#visit(expression, scope);
		if (needsParentheses) this.#close(expression.end, TEXTS.sequenceEnd);
		if (values) scope.optionalInsertions.push(this.#close(expression.end, TEXTS.returnValueEnd));
		if (suspends) this.#close(expression.end, TEXTS.suspendForReturnEnd);
	}

	#visitParameter(parameter: Node | null, scope: Scope, functionName: string): void {
		switch (parameter?.type) {
			case 'AssignmentPattern':
				this.#visitParameter(parameter.left, scope, functionName);
				if (needsOwnFrame(parameter.right)) {
					this.#visitInitializer(parameter.right, functionName, 'param-default', scope);
				} else {
					this.#visit(parameter.right, scope, parameter.left);
				}
				return;
			case 'ObjectPattern':
				for (const property of parameter.properties) {
					if (property.computed) this.#visit(property.key, scope);
					this.#visitParameter(property.type === 'RestElement' ? property : property.value, scope, functionName);
				}
				return;
			case 'ArrayPattern':
				for (const element of parameter.elements) this.#visitParameter(element, scope, functionName);
				return;
			case 'RestElement':
				return this.#visitParameter(parameter.argument, scope, functionName);
		}
	}

	/** Wraps an expression that runs outside of any function body, so that its calls have a parent. */
	#visitInitializer(expression: Node, name: string, kind: FunctionKind, scope: Scope): void {
		const initializerScope = new Scope(this.#define(expression, name, kind, scope.index));
		this.#open(expression.start, withId(TEXTS.initializer, this.#id(initializerScope)));
		this.#visit(expression, initializerScope);
		this.#close(expression.end, TEXTS.initializerEnd);
	}

	#visitStatements(statements: Node[], scope: Scope): void {
		// What is declared last is disposed first, so it can prepare the stack for what the end of the block does.
		const lastAwaitUsing = scope.canSuspend ? statements.findLast(isAwaitUsing) : undefined;
		const lastUsing = scope.canSuspend && !lastAwaitUsing ? statements.findLast(isUsing) : undefined;
		for (const statement of statements) {
			this.#visit(statement, scope);
			if (statement === lastAwaitUsing) this.#close(statement.end, TEXTS.suspendAtEnd);
			if (statement === lastUsing) this.#close(statement.end, TEXTS.restoreAtEnd);
		}
	}

	#visitAll(nodes: Node[] | undefined, scope: Scope): void {
		for (const node of nodes ?? []) this.#visit(node, scope);
	}

	/** @param target What the value of the node is assigned to. Anonymous functions get their name from it. */
	#visit(node: Node | null | undefined, scope: Scope, target?: Node | string): void {
		if (!node) return;
		const hooks = this.#hooks.get(node);
		for (const { hook, index } of hooks?.toReversed() ?? []) {
			this.#open(node.start, withId(PROBE_TEXTS[hook][0], this.#options.baseId + index));
		}
		this.#visitWithoutProbe(node, scope, target);
		for (const { hook } of hooks ?? []) this.#close(node.end, PROBE_TEXTS[hook][1]);
	}

	#visitWithoutProbe(node: Node, scope: Scope, target: Node | string | undefined): void {
		const endsAsync = scope.hasToken && canEndAsync(node);
		if (endsAsync) this.#open(node.start, TEXTS.restoreAfter);
		const readsEval = this.#evalUses?.names.has(node);
		const ownsEval = this.#evalUses?.owners.has(node);
		if (ownsEval) this.#open(node.start, TEXTS.evalOwner);
		if (readsEval) this.#open(node.start, TEXTS.evalName);
		this.#visitNode(node, scope, target);
		if (readsEval) this.#close(node.end, TEXTS.evalNameEnd);
		if (ownsEval) this.#close(node.end, TEXTS.evalOwnerEnd);
		if (endsAsync) this.#close(node.end, TEXTS.restoreAfterEnd);
	}

	#visitNode(node: Node, scope: Scope, target: Node | string | undefined): void {
		switch (node.type) {
			case 'ParenthesizedExpression':
				return this.#visit(node.expression, scope, target);
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression':
				return this.#visitFunctionNode(node, scope, target);
			case 'ClassDeclaration':
			case 'ClassExpression':
				return this.#visitClass(node, scope, target);
			case 'Property':
				return this.#visitProperty(node, scope);
			case 'VariableDeclaration':
				this.#visitVariables(node, scope);
				return this.#endStatement(node);
			case 'AssignmentExpression':
				return this.#visitAssignment(node.left, node.right, scope, !this.#unused.has(node));
			case 'AssignmentPattern':
				return this.#visitAssignment(node.left, node.right, scope);
			case 'AwaitExpression':
			case 'YieldExpression':
				return this.#visitSuspension(node, scope);
			case 'ExpressionStatement':
				this.#noteUnused(node.expression);
				this.#visit(node.expression, scope);
				return this.#endStatement(node);
			case 'ThrowStatement':
			case 'ExportDefaultDeclaration':
				forEachChild(node, (child) => this.#visit(child, scope));
				return this.#endStatement(node);
			case 'ReturnStatement':
				if (node.argument) this.#visitReturnValue(node.argument, scope);
				return this.#endStatement(node);
			case 'LabeledStatement':
				// The text around the loop has to be around its labels, too.
				if (canEndAsync(node)) return this.#visitNode(withoutLabels(node), scope, undefined);
				break;
			case 'ForInStatement':
				this.#visitLoopVariable(node.left, scope);
				this.#visit(node.right, scope);
				return this.#visit(node.body, scope);
			case 'ForOfStatement':
				return this.#visitForOf(node, scope);
			case 'TryStatement':
				return this.#visitTry(node, scope);
			case 'BlockStatement':
				return this.#visitStatements(node.body, scope);
			case 'WithStatement':
				this.#visit(node.object, scope);
				return this.#skipWithBody(node.body, scope);
			case 'CallExpression':
				if (isDirectEval(node)) return this.#visitDirectEval(node, scope);
				rejectMisreadAwait(node.callee);
				break;
			case 'ImportExpression':
				this.#open(node.source.start, TEXTS.importUrl);
				this.#visit(node.source, scope);
				this.#close(node.source.end, TEXTS.importUrlEnd);
				return this.#visit(node.options, scope);
			case 'MemberExpression':
				rejectMisreadAwait(node.object);
				break;
			case 'TaggedTemplateExpression':
				rejectMisreadAwait(node.tag);
				break;
		}
		forEachChild(node, (child) => this.#visit(child, scope));
	}

	#visitFunctionNode(node: Node, scope: Scope, target: Node | string | undefined): void {
		const isDeclaration = node.type === 'FunctionDeclaration';
		if (isDeclaration && node.id && !scope.topLevelFunctions.has(node)) scope.varNames.add(node.id.name);
		const name = node.id ? node.id.name : isDeclaration ? 'default' : nameOf(target);
		const kind = node.type === 'ArrowFunctionExpression' ? 'arrow' : 'function';
		this.#visitFunction(node, this.#define(node, name, kind, scope.index), name);
	}

	#visitProperty(property: Node, scope: Scope): void {
		const { key, value, kind } = property;
		if (value.type === 'FunctionExpression' && (property.method || kind !== 'init')) {
			return this.#visitMethod(property, keyName(property), kind === 'init' ? 'method' : kind, scope);
		}
		if (property.computed) this.#visit(key, scope);
		this.#visit(value, scope, keyName(property));
	}

	/** Visits a method, getter, setter or constructor of a class or an object literal. */
	#visitMethod(member: Node, name: string, kind: FunctionKind, scope: Scope): void {
		// Its position is the position of its name. Source maps point there too, and not to the parameters.
		const index = this.#define(member.value, name, kind, scope.index, this.#startOfMember(member));
		if (member.computed) this.#visit(member.key, scope);
		this.#visitFunction(member.value, index, name);
	}

	/** Parsers disagree about whether a member starts before or after its decorators. */
	#startOfMember(member: Node): number {
		const decorator: Node | undefined = member.decorators?.at(-1);
		return decorator ? skipTrivia(this.#source, decorator.end) : member.start;
	}

	#visitClass(node: Node, scope: Scope, target: Node | string | undefined): void {
		const className =
			node.id?.name || nameOf(target) || (node.type === 'ClassDeclaration' ? 'default' : '(anonymous class)');
		this.#visitAll(node.decorators, scope);
		this.#visit(node.superClass, scope);
		for (const member of node.body.body) this.#visitClassMember(member, className, scope);
	}

	#visitClassMember(member: Node, className: string, scope: Scope): void {
		if (member.type === 'StaticBlock') {
			const blockScope = new Scope(this.#define(member, className, 'static-block', scope.index), { hasToken: true });
			const start = skipTrivia(this.#source, member.start + 'static'.length) + 1;
			return this.#visitBody(bodyOf(member.body, start, member.end - 1), blockScope, [], TEXTS.functionBodyEnd);
		}

		this.#visitAll(member.decorators, scope);
		const isPrivate = member.key.type === 'PrivateIdentifier';
		const name = `${className}${member.static || isPrivate ? '.' : '#'}${keyName(member)}`;
		if (member.type === 'MethodDefinition') {
			const isConstructor = member.kind === 'constructor';
			return this.#visitMethod(member, isConstructor ? className : name, member.kind, scope);
		}

		if (member.computed) this.#visit(member.key, scope);
		if (!member.value) return;
		if (needsOwnFrame(member.value)) {
			this.#visitInitializer(member.value, name, member.static ? 'static-field' : 'field', scope);
			this.#endStatement(member);
		} else {
			this.#visit(member.value, new Scope(scope.index), name);
		}
	}

	#visitVariables(declaration: Node, scope: Scope): void {
		if (declaration.kind === 'await using') scope.suspensions++;
		for (const { id, init } of declaration.declarations) {
			if (declaration.kind === 'var') for (const name of boundNames(id)) scope.varNames.add(name);
			this.#visitAssignment(id, init, scope);
		}
	}

	#noteUnused(expression: Node): void {
		const inner = withoutParentheses(expression);
		if (inner.type === 'SequenceExpression') for (const part of inner.expressions) this.#noteUnused(part);
		else this.#unused.add(inner);
	}

	/** @param isUsed Whether the code gets the value from the assignment, as in `a = [b] = c`. */
	#visitAssignment(target: Node, value: Node | null, scope: Scope, isUsed = false): void {
		const { suspensions } = scope;
		this.#visit(target, scope);
		if (value && target.type === 'ArrayPattern' && scope.suspensions > suspensions && !isUsed) {
			this.#visitSlowIterable(value, scope);
		} else {
			this.#visit(value, scope, target);
		}
	}

	/**
	 * Visits an iterable whose iterator the browser can call while the function is away. For example, if the promise in
	 * `const [a = await promise] = iterable` rejects, the browser calls `return()` right away. An array pattern inside of
	 * another pattern can get its iterable from there, so that isn't covered. Neither is `a = [b = await promise] = c`,
	 * where `a` must not get what this inserts.
	 */
	#visitSlowIterable(iterable: Node, scope: Scope): void {
		this.#open(iterable.start, TEXTS.slowIterable);
		this.#visit(iterable, scope);
		this.#close(iterable.end, TEXTS.slowIterableEnd);
	}

	/** Visits `const x` in `for (const x of y)`, which isn't a statement of its own. */
	#visitLoopVariable(node: Node, scope: Scope): void {
		if (node.type === 'VariableDeclaration') this.#visitVariables(node, scope);
		else this.#visit(node, scope);
	}

	/**
	 * Adds the semicolon after a statement or a class field that ends with inserted text, if the engine would have done it
	 * at the end of the line. The inserted text ends with a parenthesis, and `yield⏎(a)` would become a call: `f(yield)(a)`.
	 */
	#endStatement(node: Node): void {
		if (this.#closings.at(-1)?.position !== node.end || this.#source[node.end - 1] === ';') return;
		const next = this.#source[skipTrivia(this.#source, node.end)];
		if (next !== undefined && next !== ';' && next !== '}') this.#close(node.end, TEXTS.semicolon);
	}

	#visitSuspension(node: Node, scope: Scope): void {
		scope.suspensions++;
		this.#open(node.start, TEXTS.resume);
		if (node.argument) {
			this.#open(node.argument.start, node.delegate ? TEXTS.delegate : TEXTS.suspend);
			this.#visit(node.argument, scope);
			this.#close(node.argument.end, TEXTS.suspendEnd);
		} else {
			this.#close(node.end, TEXTS.suspendWithoutOperand);
		}
	}

	#visitForOf(loop: Node, scope: Scope): void {
		const suspensions = scope.suspensions;
		this.#visitLoopVariable(loop.left, scope);
		const isSlow = scope.suspensions > suspensions;
		if (loop.await) {
			scope.suspensions++;
			this.#open(loop.right.start, TEXTS.forAwaitIterable);
			this.#visit(loop.right, scope);
			this.#close(loop.right.end, TEXTS.forAwaitIterableEnd);
		} else if (isSlow) {
			this.#visitSlowIterable(loop.right, scope);
		} else {
			this.#visit(loop.right, scope);
		}

		// With `await using`, the end of an iteration waits, too.
		if (loop.await || disposesAsync(loop)) {
			this.#open(loop.body.start, TEXTS.restoreBefore);
			if (disposesAsync(loop)) this.#open(loop.body.start, TEXTS.suspendAtEnd);
			this.#visit(loop.body, scope);
			this.#close(loop.body.end, TEXTS.restoreBeforeEnd);
			return;
		}
		// If the body ends early, for example with an `await` that throws, the browser calls `return()` of the iterator.
		const opening = this.#open(loop.body.start, '');
		const suspensionsBefore = scope.suspensions;
		this.#visit(loop.body, scope);
		if (isSlow || scope.suspensions === suspensionsBefore) return;
		opening.text = TEXTS.restoreAfter;
		this.#close(loop.body.end, TEXTS.restoreAfterEnd);
	}

	#visitTry({ block, handler, finalizer }: Node, scope: Scope): void {
		this.#visit(block, scope);
		if (handler) {
			this.#visit(handler.param, scope);
			if (scope.hasToken) this.#noteCaught(handler, scope);
			// Another block around this one would allow it to redeclare the parameter.
			this.#visitNode(handler.body, scope, undefined);
		}
		if (finalizer) {
			// In other functions, the frames above this one have already been left.
			if (scope.hasToken && scope.canSuspend) this.#open(finalizer.start + 1, TEXTS.restore);
			this.#visit(finalizer, scope);
		}
	}

	#noteCaught({ param, body }: Node, scope: Scope): void {
		if (!param) scope.optionalInsertions.push(this.#open(body.start, TEXTS.caughtVariable));
		const name = param ? this.#source.slice(param.start, param.end) : '__fte';
		const text = /^[\w$]+$/.test(name) ? withName(TEXTS.caught, name) : TEXTS.caughtPattern;
		scope.optionalInsertions.push(this.#open(body.start + 1, text));
	}

	/**
	 * Leaves the body of a `with` statement as it is. The names of the hooks could mean something else in there: sandboxes
	 * use a proxy that has every name. The declarations in it still belong to the function around it.
	 */
	#skipWithBody(body: Node, scope: Scope): void {
		const skip = (node: Node): void => {
			if (isFunction(node)) {
				this.#warnings.add(WITH_WARNING);
				if (node.type === 'FunctionDeclaration') scope.varNames.add(node.id.name);
				return;
			}
			if (node.type === 'VariableDeclaration' && node.kind === 'var') {
				for (const { id } of node.declarations) for (const name of boundNames(id)) scope.varNames.add(name);
			}
			if (isDirectEval(node)) scope.hasDirectEval = true;
			if (isDirectEval(node) || node.type === 'ClassBody') this.#warnings.add(WITH_WARNING);
			forEachChild(node, skip);
		};
		skip(body);
	}

	#visitDirectEval(call: Node, scope: Scope): void {
		scope.hasDirectEval = true;
		const [code, ...rest]: Node[] = call.arguments;
		if (code && code.type !== 'SpreadElement') {
			this.#open(code.start, TEXTS.evalCode);
			this.#visit(code, scope);
			this.#close(code.end, TEXTS.evalCodeEnd);
		} else {
			this.#visit(code, scope);
		}
		this.#visitAll(rest, scope);
	}

	#open(position: number, text: string): Insertion {
		const insertion = { position, text };
		this.#openings.push(insertion);
		return insertion;
	}

	#close(position: number, text: string): Insertion {
		const insertion = { position, text };
		this.#closings.push(insertion);
		return insertion;
	}

	/** Puts the insertions into the source. */
	#merge(): { code: string; offsets: OffsetTable } {
		const source = this.#source;
		const byPosition = (a: Insertion, b: Insertion) => a.position - b.position; // Sorting is stable.
		const hasText = ({ text }: Insertion) => text !== '';
		const openings = this.#openings.filter(hasText).sort(byPosition);
		const closings = this.#closings.filter(hasText).sort(byPosition);
		const offsets: OffsetTable = { positions: [], inserted: [] };
		let code = '';
		let end = 0;
		let insertedLength = 0;
		let nextOpening = 0;
		let nextClosing = 0;
		while (nextOpening < openings.length || nextClosing < closings.length) {
			const opening = openings[nextOpening];
			const closing = closings[nextClosing];
			// At the same position, the code before it has to be closed first.
			const isClosing = closing !== undefined && (!opening || closing.position <= opening.position);
			const { position, text } = isClosing ? closing : opening!;
			if (isClosing) nextClosing++;
			else nextOpening++;

			if (position > end || offsets.positions.length === 0) {
				code += source.slice(end, position);
				end = position;
				offsets.positions.push(position);
				offsets.inserted.push(insertedLength);
				// `yield/re/` and `await[x]`
				if (text.startsWith('_') && /[\w$]/.test(source.charAt(position - 1))) {
					code += TEXTS.separator;
					insertedLength += TEXTS.separator.length;
				}
			}
			code += text;
			insertedLength += text.length;
			offsets.inserted[offsets.inserted.length - 1] = insertedLength;
		}
		return { code: code + source.slice(end), offsets };
	}
}

/** Skips the directives, such as `'use strict'`, at the start of a body between two offsets. */
function bodyOf(statements: Node[], start: number, end: number): Body {
	let directives = 0;
	while (typeof statements[directives]?.directive === 'string') directives++;
	return {
		statements: statements.slice(directives),
		start: directives > 0 ? statements[directives - 1]!.end : start,
		end,
		afterDirective: directives > 0,
	};
}

/**
 * `meriyah` 7.4.7 reads `await a++⏎(b)` as the call `(await a++)(b)`, but it's two statements. Without parentheses, there
 * is no other way to get such a tree, and instrumenting it would really turn it into a call.
 */
function rejectMisreadAwait(operand: Node): void {
	if (operand.type === 'AwaitExpression') throw new Error('The parser misread the end of an `await` expression');
}

function withoutLabels(statement: Node): Node {
	while (statement.type === 'LabeledStatement') statement = statement.body;
	return statement;
}

/** Names that are declared with `let`, `const`, `using` and `class`. */
function lexicalNames(statements: Node[]): string[] {
	return statements.flatMap((statement) => {
		if (statement.type === 'ClassDeclaration') return boundNames(statement.id);
		if (statement.type !== 'VariableDeclaration' || statement.kind === 'var') return [];
		return statement.declarations.flatMap(({ id }: Node) => boundNames(id));
	});
}

function isUsing(node: Node): boolean {
	return node.type === 'VariableDeclaration' && node.kind === 'using';
}

function isAwaitUsing(node: Node | null): boolean {
	return node?.type === 'VariableDeclaration' && node.kind === 'await using';
}

/** Whether a statement has `await using` declarations of its own, so that it waits at its end. */
function disposesAsync(statement: Node): boolean {
	switch (statement.type) {
		case 'BlockStatement':
			return statement.body.some(isAwaitUsing);
		case 'ForStatement':
			return isAwaitUsing(statement.init);
		case 'ForOfStatement':
			return isAwaitUsing(statement.left);
		case 'TryStatement':
			// See `#visitTry()`.
			return !!statement.handler && disposesAsync(statement.handler.body);
		default:
			return false;
	}
}

/** Whether a statement can wait after its last own code. `continue` needs the label to be next to its loop. */
function canEndAsync(statement: Node): boolean {
	const loop = withoutLabels(statement);
	const isLoop = loop.type === 'ForOfStatement' || loop.type === 'ForStatement';
	return (isLoop || loop === statement) && (loop.await || disposesAsync(loop));
}

/**
 * Whether an initializer has to be wrapped to give its calls a parent. That isn't possible for an anonymous function or
 * class, which gets its name from what it's assigned to, or around a direct `eval()`, which can declare variables.
 */
function needsOwnFrame(initializer: Node): boolean {
	const expression = withoutParentheses(initializer);
	if (isFunction(expression) || (expression.type === 'ClassExpression' && !expression.id)) return false;
	let hasCall = false;
	let hasDirectEval = false;
	const search = (node: Node) => {
		if (isFunction(node)) return;
		switch (node.type) {
			case 'CallExpression':
			case 'NewExpression':
			case 'TaggedTemplateExpression':
			case 'ImportExpression':
				hasCall = true;
				hasDirectEval ||= isDirectEval(node);
		}
		forEachChild(node, search);
	};
	search(expression);
	return hasCall && !hasDirectEval;
}

function keyName({ key, computed }: Node): string {
	if (computed) return '[computed]';
	return key.type === 'PrivateIdentifier' ? `#${key.name}` : String(key.name ?? key.value);
}

/** The name that an anonymous function gets from what it's assigned to. */
function nameOf(target: Node | string | undefined): string {
	if (typeof target === 'string') return target;
	switch (target?.type) {
		case 'Identifier':
			return target.name;
		// Only some parsers have a node for it. Engines don't use the name in `(name) = () => {}`, but it's still useful.
		case 'ParenthesizedExpression':
			return nameOf(target.expression);
		case 'ThisExpression':
			return 'this';
		case 'MemberExpression': {
			const { object, property } = target;
			if (target.computed) return `${nameOf(object)}[]`;
			return `${nameOf(object)}.${property.type === 'PrivateIdentifier' ? '#' : ''}${property.name}`;
		}
		default:
			return '';
	}
}
