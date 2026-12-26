import { forEachChild, hasOptionalPart, isDirectEval, isFunction, withoutParentheses, type Node } from './syntax.ts';

/** They always have the same value. */
const CONSTANTS = new Set(['undefined', 'NaN', 'Infinity']);

/** An expression whose value is recorded, and how. */
export interface FoundProbe {
	node: Node;
	/**
	 * - `value`: the value can be a part of the report.
	 * - `look`: it only decides about a call. The hook doesn't look into objects.
	 * - `method`: the same for `a.b` in `a.b()`, which has to stay as it is, so that `b` gets the right `this`.
	 */
	hook: 'value' | 'look' | 'method';
	/** What the hook is around. For `method`, that's the object. */
	around: Node;
}

/**
 * Finds the expressions of a function whose values can say why it takes another path: what it reads from variables and
 * objects, what its calls return, and the conditions. The functions inside of it aren't part of it.
 *
 * It leaves out every place where a call around the expression would change what the code does. For example, an
 * assignment needs its target.
 *
 * @param root The node of a function, a script or an initializer.
 * @returns The expressions, an outer one after the ones inside of it, so in the order in which they get their values.
 */
export function findProbes(root: Node): FoundProbe[] {
	const probes: FoundProbe[] = [];

	function addValue(node: Node): void {
		probes.push({ node, hook: 'value', around: node });
	}

	function addLook(around: Node): void {
		probes.push({ node: withoutParentheses(around), hook: 'look', around });
	}

	/** Visits an expression whose value the code uses. */
	function read(node: Node | null | undefined): void {
		if (!node) return;
		switch (node.type) {
			case 'ParenthesizedExpression':
				return read(node.expression);
			case 'Identifier':
				// The hooks for `eval` have to stay next to it.
				if (!CONSTANTS.has(node.name) && node.name !== 'eval') addValue(node);
				return;
			case 'ThisExpression':
				addValue(node);
				return;
			case 'MemberExpression':
			case 'CallExpression':
			case 'ChainExpression':
				visitAccess(node);
				if (!isDirectEval(node) && node.callee?.type !== 'Super') addValue(node);
				return;
			case 'NewExpression':
				// `new a.b()` would mean something else with a call in it.
				node.arguments.forEach(readElement);
				addValue(node);
				return;
			case 'BinaryExpression':
			case 'LogicalExpression':
			case 'AwaitExpression':
			case 'YieldExpression':
			case 'TemplateLiteral':
				forEachChild(node, read);
				addValue(node);
				return;
			case 'UnaryExpression':
				visitUnary(node);
				return;
			case 'TemplateElement':
			case 'PrivateIdentifier':
			case 'Literal':
			case 'MetaProperty':
				return;
			default:
				visit(node);
		}
	}

	function readElement(node: Node | null): void {
		read(node?.type === 'SpreadElement' ? node.argument : node);
	}

	function visitUnary({ operator, argument }: Node): void {
		const operand = withoutParentheses(argument);
		// `typeof` works with a variable that doesn't exist, and `delete` needs the property itself.
		if (operator === 'typeof' && operand.type === 'Identifier') return;
		if (operator === 'delete') visitAccess(operand);
		else read(operand);
	}

	/**
	 * Visits what a property is read from, or what a call gets, but not the property or the function itself.
	 *
	 * @param inChain Whether it can be after a `?.`, so that it has to stay in one piece.
	 */
	function visitAccess(expression: Node, inChain = false): void {
		const node = withoutParentheses(expression);
		switch (node.type) {
			case 'ChainExpression':
				return visitAccess(node.expression, true);
			case 'MemberExpression':
				readObject(node.object, inChain);
				// It decides whether the chain goes on. If the chain ended before, it's undefined, which ends it here as well.
				if (node.optional && isAccess(node.object) && !isDirectEval(node.object)) addLook(node.object);
				if (node.computed) read(node.property);
				return;
			case 'CallExpression':
				visitCallee(node.callee, inChain);
				lookAtCallee(node.callee);
				return node.arguments.forEach(readElement);
			case 'TaggedTemplateExpression':
				visitCallee(node.tag, inChain);
				return node.quasi.expressions.forEach(read);
			case 'Identifier':
			case 'Super':
				return;
			default:
				read(node);
		}
	}

	function readObject(object: Node, inChain: boolean): void {
		if (inChain && isAccess(object)) visitAccess(object, true);
		else if (object.type !== 'Super') read(object);
	}

	function visitCallee(callee: Node, inChain: boolean): void {
		const { type } = withoutParentheses(callee);
		if (type === 'CallExpression' && !inChain) read(callee);
		else visitAccess(callee, inChain);
	}

	/** Adds the function that a call gets, except where the hook would change the call. */
	function lookAtCallee(callee: Node): void {
		const node = withoutParentheses(callee);
		switch (node.type) {
			case 'Identifier':
				if (node.name !== 'eval') addLook(callee);
				return;
			case 'ConditionalExpression':
			case 'SequenceExpression':
				return addLook(callee);
			case 'MemberExpression': {
				const { object, property } = node;
				const isSpecial = object.type === 'Super' || property.type === 'PrivateIdentifier' || property.name === 'eval';
				// A `?.` in the object can end the whole chain, and not only the object.
				if (isSpecial || hasOptionalPart(object) || isDirectEval(object)) return;
				probes.push({ node, hook: 'method', around: object });
			}
		}
	}

	/** Visits what a value is assigned to. */
	function visitTarget(target: Node | null | undefined): void {
		switch (target?.type) {
			case 'ParenthesizedExpression':
				return visitTarget(target.expression);
			case 'MemberExpression':
				return visitAccess(target);
			case 'AssignmentPattern':
				visitTarget(target.left);
				return read(target.right);
			case 'ArrayPattern':
				return target.elements.forEach(visitTarget);
			case 'RestElement':
				return visitTarget(target.argument);
			case 'ObjectPattern':
				for (const property of target.properties) {
					if (property.computed) read(property.key);
					visitTarget(property.type === 'RestElement' ? property : property.value);
				}
		}
	}

	/** Visits a statement, or an expression that isn't interesting itself. */
	function visit(node: Node): void {
		if (isFunction(node)) return;
		switch (node.type) {
			case 'AssignmentExpression':
				visitTarget(node.left);
				return read(node.right);
			case 'UpdateExpression':
				return visitTarget(node.argument);
			case 'VariableDeclarator':
				visitTarget(node.id);
				return read(node.init);
			case 'TaggedTemplateExpression':
				return visitAccess(node);
			case 'ArrayExpression':
				return node.elements.forEach(readElement);
			case 'ObjectExpression':
				for (const property of node.properties) {
					if (property.type === 'SpreadElement') {
						read(property.argument);
						continue;
					}
					if (property.computed) read(property.key);
					if (!property.shorthand) read(property.value);
				}
				return;
			case 'ForInStatement':
			case 'ForOfStatement':
				if (node.left.type === 'VariableDeclaration') visit(node.left);
				else visitTarget(node.left);
				read(node.right);
				return visit(node.body);
			case 'CatchClause':
				visitTarget(node.param);
				return visit(node.body);
			case 'LabeledStatement':
				return visit(node.body);
			case 'ClassDeclaration':
			case 'ClassExpression':
				return read(node.superClass);
			case 'WithStatement':
				// The names of the hooks could mean something else in its body.
				return read(node.object);
			case 'ImportExpression':
				return read(node.source);
			case 'ExportNamedDeclaration':
				if (node.declaration) visit(node.declaration);
				return;
			case 'BreakStatement':
			case 'ContinueStatement':
			case 'ExportAllDeclaration':
			case 'ImportDeclaration':
			case 'Super':
				return;
			default:
				forEachChild(node, isStatementList(node) ? visit : read);
		}
	}

	if (isFunction(root)) {
		root.params.forEach(visitTarget);
		if (root.body.type === 'BlockStatement') visit(root.body);
		else read(root.body);
	} else if (root.type === 'Program' || root.type === 'StaticBlock') {
		visit(root);
	} else {
		read(root);
	}
	return probes;
}

function isAccess(node: Node): boolean {
	const { type } = withoutParentheses(node);
	return type === 'MemberExpression' || type === 'CallExpression';
}

function isStatementList({ type }: Node): boolean {
	return type === 'Program' || type === 'BlockStatement' || type === 'StaticBlock';
}
