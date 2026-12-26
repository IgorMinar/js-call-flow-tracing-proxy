/** Finds out which values decide about a condition, from the syntax. */

import { boundNames, forEachChild, isFunction, withoutParentheses, type Node } from '../instrument/syntax.ts';
import type { FunctionRecord } from '../trace/types.ts';
import { pathTo } from './conditions.ts';

/**
 * Whether a condition contains the expression that starts at an offset, or gets a variable from it. The variable can also
 * be a parameter, for an expression in a call of the function.
 *
 * @param fn The function that the condition is in.
 */
export function leadsTo(
	program: Node,
	fn: FunctionRecord,
	offset: number,
	condition: { start: number; end: number },
): boolean {
	const node = pathTo(program, condition.start, condition.end)?.at(-1);
	const variables = findVariables(program, fn);
	const known = new Set<string>();
	const inputs = node ? [node] : [];
	// The list gets longer while it's read.
	for (const input of inputs) {
		if (input.start <= offset && offset < input.end) return true;
		for (const name of namesIn(input)) {
			if (known.has(name)) continue;
			known.add(name);
			inputs.push(...(variables.get(name) ?? []));
		}
	}
	return false;
}

/** The expressions that the variables and parameters of a function get their values from. */
function findVariables(program: Node, { start, end, name }: FunctionRecord): Map<string, Node[]> {
	const variables = new Map<string, Node[]>();
	const assign = (target: Node, value: Node | null | undefined): void => {
		if (!value) return;
		for (const name of boundNames(target)) variables.set(name, [...(variables.get(name) ?? []), value]);
	};
	let parameters: Node[] | undefined;
	const calls: Node[] = [];
	const ownName = lastName(name);
	const visit = (node: Node): void => {
		if (start <= node.start && node.end <= end) {
			if (isFunction(node)) parameters ??= node.params;
			if (node.type === 'VariableDeclarator') assign(node.id, node.init);
			if (node.type === 'AssignmentExpression' || node.type === 'AssignmentPattern') assign(node.left, node.right);
			if (node.type === 'ForOfStatement') assign(loopVariable(node), node.right);
		}
		if (node.type === 'CallExpression' && ownName && nameOfCallee(node) === ownName) calls.push(node);
		forEachChild(node, visit);
	};
	visit(program);
	for (const call of calls) {
		for (const [index, parameter] of (parameters ?? []).entries()) assign(parameter, call.arguments[index]);
	}
	return variables;
}

/** What a loop assigns each element to. */
function loopVariable({ left }: Node): Node {
	return left.type === 'VariableDeclaration' ? left.declarations[0].id : left;
}

/** The variables that an expression reads, without the ones in the functions inside of it. */
function namesIn(node: Node): string[] {
	if (node.type === 'Identifier') return [node.name];
	if (isFunction(node)) return [];
	if (node.type === 'MemberExpression' && !node.computed) return namesIn(node.object);
	const names: string[] = [];
	forEachChild(node, (child) => names.push(...namesIn(child)));
	return names;
}

function nameOfCallee({ callee }: Node): string | undefined {
	const node = withoutParentheses(callee);
	if (node.type === 'Identifier') return node.name;
	return node.type === 'MemberExpression' && !node.computed ? node.property.name : undefined;
}

/** `load` for `Cart#load`. Undefined for a function without a name. */
function lastName(name: string): string | undefined {
	return /(?:^|[.#\s])([\p{ID_Start}$_][\p{ID_Continue}$]*)$/u.exec(name)?.[1];
}
