/**
 * Finds the conditions that decide whether the code at a place in a function runs, from the function's syntax.
 *
 * It only knows what is certain. Everything else is an `unknown` condition: the reader then can't tell why the code
 * stopped there, and says nothing.
 */

import { forEachChild, isFunction, withoutParentheses, type Node } from '../instrument/syntax.ts';

/** What the value of an expression has to be, so that the code goes on to the place. */
export type Need =
	/** `filled` is about a list, for a loop over its elements. */
	| { type: 'truthy' | 'nullish' | 'filled'; is: boolean }
	/** For `switch`: the value in words, as the page describes it. */
	| { type: 'one-of'; values: string[]; is: boolean };

export type Condition =
	/** One expression. */
	| {
			type: 'test';
			node: Node;
			need: Need;
			/** Inside a loop that is around the place, too. So each step of the loop can have another outcome. */
			isInLoop?: true;
			/** The test of a loop around the place. It's true in each step, and false at the end. */
			isLoopTest?: true;
			/** In a loop before the place. The first outcome that isn't the needed one leaves the function. */
			isRepeated?: true;
	  }
	/** All of them, in the order in which they're evaluated. */
	| { type: 'all'; parts: Condition[] }
	/** One of them is enough, and the later ones aren't evaluated then. `whole` is the expression, if it's a single one. */
	| { type: 'any'; parts: Condition[]; whole?: Condition; isInLoop?: true }
	| { type: 'unknown'; isInLoop?: true };

const UNKNOWN: Condition = { type: 'unknown' };

/** Control never gets to what comes after a statement. */
const NEVER = Symbol('never');

/** What is needed to get to the end of a statement. Empty if nothing in it leaves it. */
type Passing = Condition[] | typeof NEVER;

/** Expressions as the page describes them have at most this many characters. */
const LONGEST_LITERAL = 80;

/**
 * The conditions for the last node of a path, in the order in which they're evaluated.
 *
 * @param path The nodes from a function (or a script) to the place, outermost first.
 */
export function conditionsFor(path: readonly Node[]): Condition[] {
	const conditions: Condition[] = [];
	let isInLoop = false;
	for (const [index, parent] of path.entries()) {
		const child = path[index + 1];
		if (!child) break;
		const found = conditionsBetween(parent, child);
		conditions.push(...(isInLoop ? found.map(inLoop) : found));
		isInLoop ||= isLoop(parent) && child !== parent.init && child !== parent.right;
	}
	const last = path.at(-1);
	const own = last ? conditionsInChain(last) : [];
	return [...conditions, ...(isInLoop ? own.map(inLoop) : own)];
}

/** The nodes from the root to the one at these offsets, or `undefined` if there is no such node. */
export function pathTo(root: Node, start: number, end: number): Node[] | undefined {
	const path = [root];
	for (let node: Node | undefined = root; node;) {
		let next: Node | undefined;
		forEachChild(node, (child) => {
			if (child.start <= start && end <= child.end) next ??= child;
		});
		if (next) path.push(next);
		node = next;
	}
	const last = path.at(-1)!;
	return last.start === start && last.end === end ? path : undefined;
}

function isLoop({ type }: Node): boolean {
	return /^(?:While|DoWhile|For|ForIn|ForOf)Statement$/.test(type);
}

function inLoop(condition: Condition): Condition {
	return condition.type === 'all' ? condition : { ...condition, isInLoop: true };
}

/** What is needed to get from the start of a node to one of its children. */
function conditionsBetween(parent: Node, child: Node): Condition[] {
	switch (parent.type) {
		case 'IfStatement':
		case 'ConditionalExpression':
			return child === parent.test ? [] : test(parent.test, { type: 'truthy', is: child === parent.consequent });
		case 'LogicalExpression':
			if (child === parent.left) return [];
			if (parent.operator === '??') return test(parent.left, { type: 'nullish', is: true });
			return test(parent.left, { type: 'truthy', is: parent.operator === '&&' });
		case 'AssignmentExpression':
			// The old value of a target isn't observed.
			return child === parent.right && /^(?:&&|\|\||\?\?)=$/.test(parent.operator) ? [UNKNOWN] : [];
		case 'AssignmentPattern':
			return child === parent.right ? [UNKNOWN] : [];
		case 'WhileStatement':
			return child === parent.body ? loopTest(parent.test) : [];
		case 'ForStatement':
			if (child === parent.body) return parent.test ? loopTest(parent.test) : [];
			return child === parent.update ? [UNKNOWN] : [];
		case 'DoWhileStatement':
			return child === parent.test && jumpsIn(parent.body).length > 0 ? [UNKNOWN] : [];
		case 'ForOfStatement':
			if (child === parent.right) return [];
			return child === parent.body && !parent.await ? test(parent.right, { type: 'filled', is: true }) : [UNKNOWN];
		case 'ForInStatement':
			return child === parent.right ? [] : [UNKNOWN];
		case 'Program':
		case 'BlockStatement':
		case 'StaticBlock':
			return before(parent.body, child);
		case 'SwitchStatement':
			return child === parent.discriminant ? [] : [caseCondition(parent, child)];
		case 'SwitchCase':
			return child === parent.test ? [UNKNOWN] : before(parent.consequent, child);
		case 'TryStatement':
			return child === parent.handler ? [UNKNOWN] : [];
		case 'CallExpression':
			return parent.arguments.includes(child) ? conditionsInChain(parent) : [];
		case 'MemberExpression':
			return child === parent.property ? conditionsInChain(parent) : [];
		case 'WithStatement':
			return child === parent.body ? [UNKNOWN] : [];
		case 'ClassBody':
			return [UNKNOWN];
		default:
			return [];
	}
}

/** What each `?.` in front of a call or a property needs. */
export function conditionsInChain(node: Node): Condition[] {
	if (node.type === 'ChainExpression') return conditionsInChain(node.expression);
	const object = node.type === 'CallExpression' ? node.callee : node.type === 'MemberExpression' ? node.object : null;
	if (!object) return [];
	return [...conditionsInChain(object), ...(node.optional ? test(object, { type: 'nullish', is: false }) : [])];
}

function before(statements: Node[], child: Node): Condition[] {
	const passing = passingAll(statements.slice(0, statements.indexOf(child)));
	// Only function declarations can be used although control never gets there.
	return passing === NEVER ? [UNKNOWN] : passing;
}

function loopTest(node: Node): Condition[] {
	const conditions = test(node, { type: 'truthy', is: true });
	const [condition] = conditions;
	if (conditions.length === 1 && condition?.type === 'test') return [{ ...condition, isLoopTest: true }];
	// Its parts can have another outcome in each step. If the whole expression is false right away, that's certain, too.
	return [{ type: 'test', node: valueOf(node), need: { type: 'truthy', is: true }, isLoopTest: true }];
}

/** Splits an expression into the parts that decide about its value. */
function test(expression: Node, need: Need): Condition[] {
	const node = valueOf(expression);
	if (need.type === 'truthy') {
		if (node.type === 'UnaryExpression' && node.operator === '!') return test(node.argument, { ...need, is: !need.is });
		if (node.type === 'LogicalExpression' && node.operator !== '??') {
			const parts = [test(node.left, need), test(node.right, need)];
			// `a && b` is true if both are, and `a || b` is false if both are.
			if (need.is === (node.operator === '&&')) return parts.flat();
			return [{ type: 'any', parts: parts.map(all), whole: { type: 'test', node, need } }];
		}
	}
	return [{ type: 'test', node, need }];
}

/** The part of an expression that has its value. */
function valueOf(expression: Node): Node {
	const node = withoutParentheses(expression);
	if (node.type === 'AssignmentExpression' && node.operator === '=') return valueOf(node.right);
	if (node.type === 'SequenceExpression') return valueOf(node.expressions.at(-1));
	return node;
}

function all(parts: Condition[]): Condition {
	return parts.length === 1 ? parts[0]! : { type: 'all', parts };
}

function caseCondition({ discriminant, cases }: Node, child: Node): Condition {
	const index: number = cases.indexOf(child);
	let first = index;
	// Without a `break`, the code of a case goes on in the next one.
	for (; first > 0; first--) {
		const passing = passingAll(cases[first - 1].consequent);
		if (passing === NEVER) break;
		if (passing.length > 0) return UNKNOWN;
	}
	const own: Node[] = cases.slice(first, index + 1);
	const hasDefault = own.some((node) => !node.test);
	const relevant: Node[] = hasDefault ? cases.filter((node: Node) => node.test && !own.includes(node)) : own;
	const values = relevant.map((node) => literalValue(node.test));
	if (values.includes(undefined)) return UNKNOWN;
	return {
		type: 'test',
		node: valueOf(discriminant),
		need: { type: 'one-of', values: values as string[], is: !hasDefault },
	};
}

/** A literal in the words of the page, see `createDescription()` in the runtime. */
function literalValue(expression: Node): string | undefined {
	const node = withoutParentheses(expression);
	if (node.type !== 'Literal' || node.regex || node.bigint) return undefined;
	if (typeof node.value !== 'string') return String(node.value);
	return node.value.length <= LONGEST_LITERAL ? JSON.stringify(node.value) : undefined;
}

// --- Statements that can leave the function, a loop or a block

function passingAll(statements: readonly Node[]): Passing {
	const conditions: Condition[] = [];
	for (const statement of statements) {
		const passing = passingOf(statement);
		if (passing === NEVER) return NEVER;
		conditions.push(...passing);
	}
	return conditions;
}

/** What is needed to get past a statement. Errors that a call throws don't count, because they're no condition. */
function passingOf(node: Node): Passing {
	const jumps = jumpsIn(node);
	if (jumps.length === 0) return [];
	switch (node.type) {
		case 'ReturnStatement':
		case 'ThrowStatement':
		case 'BreakStatement':
		case 'ContinueStatement':
			return NEVER;
		case 'BlockStatement':
			return passingAll(node.body);
		case 'IfStatement':
			return passingIf(node);
		case 'LabeledStatement':
			return jumpsIn(node.body).length === jumps.length ? passingOf(node.body) : [UNKNOWN];
		case 'WhileStatement':
		case 'ForStatement':
		case 'DoWhileStatement':
		case 'ForOfStatement':
			// With a jump inside of the loop, it isn't clear in which steps the others can happen.
			return jumpsIn(node.body).length === jumps.length ? passingLoop(node) : [UNKNOWN];
		case 'TryStatement':
			if (node.handler) return [UNKNOWN];
			return passingAll([node.block, node.finalizer]);
		default:
			return [UNKNOWN];
	}
}

function passingIf({ test: condition, consequent, alternate }: Node): Passing {
	const yes = passingOf(consequent);
	const no: Passing = alternate ? passingOf(alternate) : [];
	if (yes === NEVER) return no === NEVER ? NEVER : [...test(condition, { type: 'truthy', is: false }), ...no];
	if (no === NEVER) return [...test(condition, { type: 'truthy', is: true }), ...yes];
	if (yes.length > 0 && no.length > 0) return [UNKNOWN];
	const [isTrue, others] = no.length > 0 ? [true, no] : [false, yes];
	return [{ type: 'any', parts: [all(test(condition, { type: 'truthy', is: isTrue })), all(others)] }];
}

function passingLoop(loop: Node): Passing {
	const body = passingOf(loop.body);
	if (body === NEVER) {
		if (loop.type === 'ForOfStatement') return loop.await ? [UNKNOWN] : test(loop.right, { type: 'filled', is: false });
		return loop.type === 'DoWhileStatement' || !loop.test ? NEVER : test(loop.test, { type: 'truthy', is: false });
	}
	const [condition] = body;
	const isSimple = body.length === 1 && condition?.type === 'test' && !condition.isRepeated;
	return isSimple ? [{ ...condition, isRepeated: true }] : [UNKNOWN];
}

interface Jump {
	type: 'return' | 'throw' | 'break' | 'continue';
	label?: string;
}

/** The statements in a node that end it early, with a target outside of it. */
function jumpsIn(node: Node): Jump[] {
	const label: string | undefined = node.label?.name;
	switch (node.type) {
		case 'ReturnStatement':
			return [{ type: 'return' }];
		case 'ThrowStatement':
			return [{ type: 'throw' }];
		case 'BreakStatement':
			return [{ type: 'break', ...(label !== undefined && { label }) }];
		case 'ContinueStatement':
			return [{ type: 'continue', ...(label !== undefined && { label }) }];
		case 'LabeledStatement':
			return jumpsIn(node.body).filter((jump) => jump.label !== label);
		case 'TryStatement': {
			const inBlock = jumpsIn(node.block).filter(({ type }) => type !== 'throw' || !node.handler);
			return [...inBlock, ...[node.handler, node.finalizer].flatMap((part) => (part ? jumpsIn(part) : []))];
		}
	}
	if (isFunction(node) || node.type === 'StaticBlock') return [];
	const jumps: Jump[] = [];
	forEachChild(node, (child) => jumps.push(...jumpsIn(child)));
	if (isLoop(node)) return jumps.filter(({ type, label }) => label !== undefined || !/^(?:break|continue)$/.test(type));
	if (node.type === 'SwitchStatement')
		return jumps.filter(({ type, label }) => label !== undefined || type !== 'break');
	return jumps;
}
