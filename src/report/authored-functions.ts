import { type Node, parseSync, visitorKeys } from 'oxc-parser';
import { unnamedFunction } from '../trace/names.ts';
import type { FunctionKind } from '../trace/types.ts';

/** A function in the code that the developer wrote, before a bundler or compiler changed it. */
export interface AuthoredFunction {
	/** Empty for an anonymous function. A method is `Class#method`, and a static method `Class.method`. */
	name: string;
	kind: FunctionKind;
	/** The function around this one. */
	parent: AuthoredFunction | undefined;
	/** The position to show: the name of a method or variable, or else the start of the function. */
	position: number;
	/** The function starts here, including its name and modifiers. Source maps can point anywhere in the head. */
	headStart: number;
	/** The end of the head, which is the start of the body. */
	headEnd: number;
	end: number;
}

type AnyNode = Node & { [key: string]: unknown };

/** Finds all functions of an authored file. Returns an empty list when the file can't be parsed. */
export function findAuthoredFunctions(source: string, text: string): AuthoredFunction[] {
	const isMarkup = /\.(vue|svelte|astro|html?)(\?|$)/i.test(source);
	const code = isMarkup ? blankMarkup(text) : text;

	for (const lang of languagesOf(source)) {
		try {
			const { program, errors } = parseSync('source', code, { lang, sourceType: 'unambiguous' });
			if (program.body.length > 0 || errors.length === 0) {
				return collectFunctions(program as unknown as AnyNode);
			}
		} catch {
			// The parser itself failed. Try the next language.
		}
	}
	return [];
}

/**
 * Picks the function that a source map position belongs to.
 *
 * A source map rarely points at the exact start of a function. For a method, for example, it points at the name, while
 * the function starts at the parenthesis. So this looks for a function whose head contains the position.
 */
export function functionAt(
	functions: readonly AuthoredFunction[],
	offset: number,
	kind: FunctionKind | undefined,
): AuthoredFunction | undefined {
	const candidates = functions.filter(
		(fn) => fn.headStart <= offset && offset < fn.headEnd && (fn.kind === kind || !isInitializer(fn.kind)),
	);
	// Compilers change kinds, for example from `method` to `function`. The same kind is still the best evidence, and
	// after that the innermost head.
	return candidates.sort(
		(x, y) => Number(y.kind === kind) - Number(x.kind === kind) || y.headStart - x.headStart || x.headEnd - y.headEnd,
	)[0];
}

/**
 * Picks the only function of a kind that starts between two source map positions.
 *
 * Many source maps have no position for the start of an arrow function such as `(sum, item) => …`. Then the positions
 * next to it are the end of the code before it, and its first parameter.
 */
export function functionBetween(
	functions: readonly AuthoredFunction[],
	start: number,
	end: number,
	kind: FunctionKind | undefined,
): AuthoredFunction | undefined {
	const [only, ...others] = functions.filter((fn) => start < fn.position && fn.position <= end && fn.kind === kind);
	return others.length === 0 ? only : undefined;
}

/** The name, or a description such as `loadUser > arrow fn 2`, for the second unnamed arrow function in `loadUser`. */
export function describeFunction(functions: readonly AuthoredFunction[], fn: AuthoredFunction): string {
	const parts: string[] = [];
	let current: AuthoredFunction | undefined = fn;
	while (current && !current.name && parts.length < 3) {
		const { kind, parent, headStart }: AuthoredFunction = current;
		const earlier = functions.filter(
			(other) => other.parent === parent && other.kind === kind && !other.name && other.headStart < headStart,
		);
		parts.unshift(unnamedFunction(kind, earlier.length + 1));
		current = parent;
	}
	if (current?.name) parts.unshift(current.name);
	return parts.join(' > ');
}

/** Expressions that run like a function, but that the developer didn't write as one. */
function isInitializer(kind: FunctionKind): boolean {
	return kind === 'field' || kind === 'static-field' || kind === 'param-default';
}

function languagesOf(source: string): ('jsx' | 'ts' | 'tsx')[] {
	const extension = /\.([a-z]+)(?:\?.*)?$/i.exec(source)?.[1]?.toLowerCase();
	switch (extension) {
		case 'ts':
		case 'mts':
		case 'cts':
		case 'vue':
		case 'svelte':
		case 'astro':
			return ['ts'];
		case 'tsx':
			return ['tsx'];
		default:
			return ['jsx', 'ts'];
	}
}

/** Replaces everything outside `<script>` with spaces, so that offsets and lines stay the same. */
function blankMarkup(text: string): string {
	const blank = (markup: string): string => markup.replace(/[^\n]/g, ' ');
	let result = '';
	let position = 0;
	for (const match of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
		const start = match.index + match[0].indexOf('>') + 1;
		const end = start + match[1]!.length;
		result += blank(text.slice(position, start)) + text.slice(start, end);
		position = end;
	}
	return result + blank(text.slice(position));
}

interface Visit {
	node: AnyNode;
	/** The name that an anonymous function gets here, as in `const name = () => {}`. */
	name: string;
	/** Where that name is. */
	nameStart: number;
	/** Where the statement starts, when it's only about this node, as in `export function` or `const name =`. */
	statementStart: number;
	className: string;
	parent: AuthoredFunction | undefined;
	/** True in the parameter list of `parent`. */
	isParameter: boolean;
}

const NOWHERE = { name: '', nameStart: -1, statementStart: Infinity };

function collectFunctions(program: AnyNode): AuthoredFunction[] {
	const functions: AuthoredFunction[] = [];
	// A stack instead of recursion, because generated code can nest thousands of levels deep.
	const pending: Visit[] = [{ ...NOWHERE, node: program, className: '', parent: undefined, isParameter: false }];

	const add = (fn: AuthoredFunction): AuthoredFunction => {
		functions.push(fn);
		return fn;
	};
	const addVisited = (visit: Visit, kind: FunctionKind, name: string, headEnd: number): AuthoredFunction => {
		const { node, nameStart, statementStart, parent } = visit;
		const position = nameStart >= 0 ? nameStart : node.start;
		const headStart = Math.min(statementStart, position, node.start);
		return add({ name, kind, parent, position, headStart, headEnd, end: node.end });
	};
	/** Adds a method, and visits its parts. */
	const addMethod = (visit: Visit, { key, value }: MemberNode, name: string, kind: FunctionKind): Visit[] => {
		const { node, className, parent } = visit;
		const { body, params, end } = value;
		if (!body) return []; // an overload or an abstract method
		const { start: position } = key;
		const fn = add({ name, kind, parent, position, headStart: node.start, headEnd: body.start, end });
		const part = { ...NOWHERE, className, parent: fn };
		return [
			...params.map((param) => ({ ...part, node: param, isParameter: true })),
			{ ...part, node: body, isParameter: false },
		];
	};

	for (let visit = pending.pop(); visit; visit = pending.pop()) {
		const { node, className, parent } = visit;
		const children: Visit[] = [];
		/** Visits a child that gets a name from its surroundings. */
		const named = (child: unknown, name: string, nameStart: number, extra: Partial<Visit> = {}): void => {
			if (isNode(child)) {
				const context = { ...NOWHERE, className, parent, isParameter: false };
				children.push({ ...context, node: child, name, nameStart, ...extra });
			}
		};
		const handled = new Set<string>();

		switch (node.type) {
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression': {
				const { id, body, params } = node as unknown as { id?: AnyNode; body: AnyNode | null; params: AnyNode[] };
				if (!body) break; // an overload or an abstract method
				const ownName = id ? String(id.name) : visit.name;
				const kind = node.type === 'ArrowFunctionExpression' ? 'arrow' : 'function';
				const fn = addVisited(visit, kind, ownName, body.start);
				for (const param of params) named(param, '', -1, { parent: fn, isParameter: true });
				named(body, '', -1, { parent: fn });
				handled.add('params').add('body');
				break;
			}
			case 'ExportNamedDeclaration':
				named(node.declaration, '', -1, { statementStart: node.start });
				handled.add('declaration');
				break;
			case 'VariableDeclaration':
				node.declarations.forEach((declarator, index) => {
					const statementStart = index === 0 ? Math.min(visit.statementStart, node.start) : Infinity;
					named(declarator, '', -1, { statementStart });
				});
				handled.add('declarations');
				break;
			case 'VariableDeclarator':
				named(node.init, bindingName(node.id), node.id.start, { statementStart: visit.statementStart });
				handled.add('init');
				break;
			case 'AssignmentExpression':
				named(node.right, bindingName(node.left), node.left.start);
				handled.add('right');
				break;
			case 'AssignmentPattern':
				if (visit.isParameter) {
					const { left, right } = node as unknown as { left: AnyNode; right: AnyNode };
					add({
						name: parent?.name ?? '',
						kind: 'param-default',
						parent,
						position: right.start,
						headStart: left.start,
						headEnd: right.end,
						end: right.end,
					});
				}
				named(node.right, bindingName(node.left), node.left.start);
				handled.add('right');
				break;
			case 'ExportDefaultDeclaration':
				named(node.declaration, 'default', -1, { statementStart: node.start });
				handled.add('declaration');
				break;
			case 'Property': {
				const member = node as unknown as MemberNode;
				const { key, value, method, kind, computed } = member;
				if (method || kind === 'get' || kind === 'set') {
					children.push(...addMethod(visit, member, keyName(key, computed), kind === 'init' ? 'method' : kind));
				} else {
					named(value, keyName(key, computed), key.start);
				}
				handled.add('value');
				break;
			}
			case 'ClassDeclaration':
			case 'ClassExpression': {
				const { id, body } = node as unknown as { id?: AnyNode; body: AnyNode };
				named(body, '', -1, { className: id ? String(id.name) : visit.name || '(class)' });
				handled.add('body');
				break;
			}
			case 'MethodDefinition': {
				const member = node as unknown as MemberNode;
				const { key, kind, computed, static: isStatic } = member;
				const name = kind === 'constructor' ? className : memberName(className, isStatic, keyName(key, computed));
				children.push(...addMethod(visit, member, name, kind as FunctionKind));
				handled.add('value');
				break;
			}
			case 'PropertyDefinition':
			case 'AccessorProperty': {
				const { key, value, computed, static: isStatic } = node as unknown as MemberNode;
				if (value) {
					add({
						name: memberName(className, isStatic, keyName(key, computed)),
						kind: isStatic ? 'static-field' : 'field',
						parent,
						position: key.start,
						headStart: node.start,
						headEnd: value.end,
						end: value.end,
					});
					named(value, keyName(key, computed), key.start);
				}
				handled.add('value');
				break;
			}
			case 'StaticBlock':
				addVisited(visit, 'static-block', className, node.end);
				break;
		}

		// Parentheses and type assertions don't change the name that a function gets.
		const [name, nameStart] = /^(ParenthesizedExpression|TS\w+Expression)$/.test(node.type)
			? [visit.name, visit.nameStart]
			: ['', -1];
		for (const key of visitorKeys[node.type] ?? []) {
			if (handled.has(key)) continue;
			const value = node[key];
			for (const child of Array.isArray(value) ? value : [value]) {
				named(child, name, nameStart, { isParameter: visit.isParameter });
			}
		}
		pending.push(...children);
	}
	return functions;
}

interface MemberNode {
	key: AnyNode;
	value: AnyNode & { body: AnyNode | null; params: AnyNode[] };
	kind: 'init' | 'get' | 'set' | 'method' | 'constructor';
	method?: boolean;
	computed: boolean;
	static: boolean;
}

function memberName(className: string, isStatic: boolean, key: string): string {
	return className + (isStatic ? '.' : '#') + key;
}

function keyName(key: AnyNode, computed: boolean): string {
	if (computed) return '[computed]';
	if (key.type === 'PrivateIdentifier') return `#${String(key.name)}`;
	return String(key.name ?? key.value);
}

/** `total` for `total = …`, and `cart.total` for `cart.total = …`. Empty for patterns. */
function bindingName(target: unknown): string {
	if (!isNode(target)) return '';
	switch (target.type) {
		case 'Identifier':
			return target.name;
		case 'ThisExpression':
			return 'this';
		case 'MemberExpression': {
			const object = bindingName(target.object);
			return `${object}.${target.computed ? '[]' : keyName(target.property as unknown as AnyNode, false)}`;
		}
		default:
			return '';
	}
}

function isNode(value: unknown): value is AnyNode {
	return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}
