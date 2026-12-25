import { forEachChild, isDirectEval, withoutParentheses, type Node } from './syntax.ts';

/** Where a script gets hold of `eval` for anything but a direct call. */
export interface EvalUses {
	/** `eval` as a value, such as in `const run = eval`. */
	names: Set<Node>;
	/** Objects that `eval` is read from, such as `window` in `window.eval(code)`. */
	owners: Set<Node>;
}

/**
 * Finds the expressions that can give the application another reference to `eval`. Their code gets a function that also
 * instruments. A direct call isn't one of them, because it has to call the browser's own function by its name.
 *
 * Text can only be inserted around an expression whose value is read. So this leaves out what is assigned to, the names
 * in declarations and properties, and what comes after `new`.
 */
export function findEvalUses(program: Node): EvalUses {
	const uses: EvalUses = { names: new Set(), owners: new Set() };

	const visit = (node: Node | null | undefined): void => {
		if (!node) return;
		switch (node.type) {
			case 'Identifier':
				if (node.name === 'eval') uses.names.add(node);
				return;
			case 'MemberExpression':
				if (isEvalMember(node) && node.object.type !== 'Super' && !hasOptionalPart(node.object)) {
					uses.owners.add(node.object);
				}
				return visitTarget(node);
			case 'CallExpression':
				if (!isDirectEval(node)) visit(node.callee);
				return node.arguments.forEach(visit);
			case 'NewExpression':
				if (node.callee.type === 'ParenthesizedExpression') visit(node.callee);
				return node.arguments.forEach(visit);
			case 'AssignmentExpression':
			case 'AssignmentPattern':
				visitTarget(node.left);
				return visit(node.right);
			case 'UpdateExpression':
				return visitTarget(node.argument);
			case 'UnaryExpression':
				return node.operator === 'delete' ? visitTarget(node.argument) : visit(node.argument);
			case 'ForInStatement':
			case 'ForOfStatement':
				if (node.left.type === 'VariableDeclaration') visit(node.left);
				else visitTarget(node.left);
				visit(node.right);
				return visit(node.body);
			case 'FunctionDeclaration':
			case 'FunctionExpression':
			case 'ArrowFunctionExpression':
				node.params.forEach(visitTarget);
				return visit(node.body);
			case 'ClassDeclaration':
			case 'ClassExpression':
				visit(node.superClass);
				return visit(node.body);
			case 'Property':
			case 'MethodDefinition':
			case 'PropertyDefinition':
			case 'AccessorProperty':
				if (node.computed) visit(node.key);
				if (!node.shorthand) visit(node.value);
				return;
			case 'VariableDeclarator':
				visitTarget(node.id);
				return visit(node.init);
			case 'CatchClause':
				visitTarget(node.param);
				return visit(node.body);
			case 'LabeledStatement':
				return visit(node.body);
			case 'ExportNamedDeclaration':
				return visit(node.declaration);
			case 'BreakStatement':
			case 'ContinueStatement':
			case 'Decorator':
			case 'ExportAllDeclaration':
			case 'ImportDeclaration':
			case 'MetaProperty':
			case 'WithStatement': // Hooks don't work in there.
				return;
		}
		forEachChild(node, visit);
	};

	/** Visits something that isn't read itself, but whose parts are. */
	const visitTarget = (node: Node | null | undefined): void => {
		switch (node?.type) {
			case 'ParenthesizedExpression':
				return visitTarget(node.expression);
			case 'MemberExpression':
				visit(node.object);
				if (node.computed) visit(node.property);
				return;
			case 'AssignmentPattern':
				visitTarget(node.left);
				return visit(node.right);
			case 'ArrayPattern':
				return node.elements.forEach(visitTarget);
			case 'RestElement':
				return visitTarget(node.argument);
			case 'ObjectPattern':
				for (const property of node.properties) {
					if (property.type === 'RestElement') visitTarget(property);
					else {
						if (property.computed) visit(property.key);
						visitTarget(property.value);
					}
				}
		}
	};

	visit(program);
	return uses;
}

/** `x.eval` and `x['eval']` */
function isEvalMember({ computed, property }: Node): boolean {
	if (computed) return withoutParentheses(property).value === 'eval';
	return property.type === 'Identifier' && property.name === 'eval';
}

/** Whether an expression such as `a?.b` can end the whole chain that it starts. */
function hasOptionalPart(node: Node): boolean {
	for (let part: Node | undefined = node; part; part = part.object ?? part.callee) {
		if (part.type !== 'MemberExpression' && part.type !== 'CallExpression') return false;
		if (part.optional) return true;
	}
	return false;
}
