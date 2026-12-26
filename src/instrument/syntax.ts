import type { ScriptKind } from '../trace/types.ts';

/**
 * An ESTree node with offsets. The parsers' own types differ in details that don't matter here, so only the properties
 * that every node has are typed.
 */
export interface Node {
	type: string;
	start: number;
	end: number;
	[property: string]: any;
}

interface NodeSyntax {
	/** Properties that hold child nodes, in source order. */
	children: readonly string[];
	/** Properties that tell two nodes of this type apart, apart from their children and names. */
	details?: readonly string[];
}

/** Every node type of JavaScript. JSX and TypeScript aren't here, because browsers don't run them. */
export const SYNTAX: Readonly<Record<string, NodeSyntax>> = {
	AccessorProperty: { children: ['decorators', 'key', 'value'], details: ['static'] },
	ArrayExpression: { children: ['elements'] },
	ArrayPattern: { children: ['elements'] },
	ArrowFunctionExpression: { children: ['params', 'body'], details: ['async'] },
	AssignmentExpression: { children: ['left', 'right'], details: ['operator'] },
	AssignmentPattern: { children: ['left', 'right'] },
	AwaitExpression: { children: ['argument'] },
	BinaryExpression: { children: ['left', 'right'], details: ['operator'] },
	BlockStatement: { children: ['body'] },
	BreakStatement: { children: ['label'] },
	CallExpression: { children: ['callee', 'arguments'], details: ['optional'] },
	CatchClause: { children: ['param', 'body'] },
	ChainExpression: { children: ['expression'] },
	ClassBody: { children: ['body'] },
	ClassDeclaration: { children: ['decorators', 'id', 'superClass', 'body'] },
	ClassExpression: { children: ['decorators', 'id', 'superClass', 'body'] },
	ConditionalExpression: { children: ['test', 'consequent', 'alternate'] },
	ContinueStatement: { children: ['label'] },
	DebuggerStatement: { children: [] },
	Decorator: { children: ['expression'] },
	DoWhileStatement: { children: ['body', 'test'] },
	EmptyStatement: { children: [] },
	ExportAllDeclaration: { children: ['exported', 'source', 'attributes'] },
	ExportDefaultDeclaration: { children: ['declaration'] },
	ExportNamedDeclaration: { children: ['declaration', 'specifiers', 'source', 'attributes'] },
	ExportSpecifier: { children: ['local', 'exported'] },
	ExpressionStatement: { children: ['expression'] },
	ForInStatement: { children: ['left', 'right', 'body'] },
	ForOfStatement: { children: ['left', 'right', 'body'], details: ['await'] },
	ForStatement: { children: ['init', 'test', 'update', 'body'] },
	FunctionDeclaration: { children: ['id', 'params', 'body'], details: ['async', 'generator'] },
	FunctionExpression: { children: ['id', 'params', 'body'], details: ['async', 'generator'] },
	Identifier: { children: [] },
	IfStatement: { children: ['test', 'consequent', 'alternate'] },
	ImportAttribute: { children: ['key', 'value'] },
	ImportDeclaration: { children: ['specifiers', 'source', 'attributes'] },
	ImportDefaultSpecifier: { children: ['local'] },
	ImportExpression: { children: ['source', 'options'] },
	ImportNamespaceSpecifier: { children: ['local'] },
	ImportSpecifier: { children: ['imported', 'local'] },
	LabeledStatement: { children: ['label', 'body'] },
	Literal: { children: [] },
	LogicalExpression: { children: ['left', 'right'], details: ['operator'] },
	MemberExpression: { children: ['object', 'property'], details: ['optional'] },
	MetaProperty: { children: ['meta', 'property'] },
	MethodDefinition: { children: ['decorators', 'key', 'value'], details: ['kind', 'static'] },
	NewExpression: { children: ['callee', 'arguments'] },
	ObjectExpression: { children: ['properties'] },
	ObjectPattern: { children: ['properties'] },
	ParenthesizedExpression: { children: ['expression'] },
	PrivateIdentifier: { children: [] },
	Program: { children: ['body'] },
	Property: { children: ['key', 'value'], details: ['kind', 'method'] },
	PropertyDefinition: { children: ['decorators', 'key', 'value'], details: ['static'] },
	RestElement: { children: ['argument'] },
	ReturnStatement: { children: ['argument'] },
	SequenceExpression: { children: ['expressions'] },
	SpreadElement: { children: ['argument'] },
	StaticBlock: { children: ['body'] },
	Super: { children: [] },
	SwitchCase: { children: ['test', 'consequent'] },
	SwitchStatement: { children: ['discriminant', 'cases'] },
	TaggedTemplateExpression: { children: ['tag', 'quasi'] },
	TemplateElement: { children: [] },
	TemplateLiteral: { children: ['quasis', 'expressions'] },
	ThisExpression: { children: [] },
	ThrowStatement: { children: ['argument'] },
	TryStatement: { children: ['block', 'handler', 'finalizer'] },
	UnaryExpression: { children: ['argument'], details: ['operator'] },
	UpdateExpression: { children: ['argument'], details: ['operator', 'prefix'] },
	VariableDeclaration: { children: ['declarations'], details: ['kind'] },
	VariableDeclarator: { children: ['id', 'init'] },
	WhileStatement: { children: ['test', 'body'] },
	WithStatement: { children: ['object', 'body'] },
	YieldExpression: { children: ['argument'], details: ['delegate'] },
};

/** How a parser must read each kind of script. Both parsers use these names. */
export function sourceTypeOf(kind: ScriptKind): 'script' | 'module' | 'commonjs' {
	switch (kind) {
		case 'module':
			return 'module';
		case 'handler': // the body of a function, so `return` is allowed
		case 'eval': // `new.target` is allowed when the eval is inside a function
			return 'commonjs';
		default:
			return 'script';
	}
}

/** Calls `visit` for each child node, in source order. */
export function forEachChild(node: Node, visit: (child: Node) => void): void {
	const syntax = SYNTAX[node.type];
	if (!syntax) throw new Error(`Unsupported syntax: ${node.type}`);
	for (const property of syntax.children) {
		const child = node[property];
		if (Array.isArray(child)) {
			// Holes in array literals and patterns are null.
			for (const element of child) if (element) visit(element);
		} else if (child) {
			visit(child);
		}
	}
}

export function isFunction(node: Node): boolean {
	return (
		node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
	);
}

export function withoutParentheses(node: Node): Node {
	while (node.type === 'ParenthesizedExpression') node = node.expression;
	return node;
}

/** Whether a call looks like a direct `eval()`, which can see and change the variables around it. */
export function isDirectEval(node: Node): boolean {
	if (node.type !== 'CallExpression' || node.optional) return false;
	const callee = withoutParentheses(node.callee);
	return callee.type === 'Identifier' && callee.name === 'eval';
}

/** Whether an expression such as `a?.b` can end the whole chain that it starts. */
export function hasOptionalPart(node: Node): boolean {
	for (let part: Node | undefined = node; part; part = part.object ?? part.callee) {
		if (part.type !== 'MemberExpression' && part.type !== 'CallExpression') return false;
		if (part.optional) return true;
	}
	return false;
}

/** The names that a declaration, a parameter or a destructuring pattern binds. */
export function boundNames(pattern: Node | null, names: string[] = []): string[] {
	switch (pattern?.type) {
		case 'Identifier':
			names.push(pattern.name);
			break;
		case 'ObjectPattern':
			for (const property of pattern.properties) {
				boundNames(property.type === 'RestElement' ? property : property.value, names);
			}
			break;
		case 'ArrayPattern':
			for (const element of pattern.elements) boundNames(element, names);
			break;
		case 'AssignmentPattern':
			boundNames(pattern.left, names);
			break;
		case 'RestElement':
			boundNames(pattern.argument, names);
			break;
	}
	return names;
}

/**
 * The offset of the first character at or after `offset` that isn't white space or part of a comment. It has to be a place
 * where no expression can continue, so that `<!--` and `-->` are comments.
 */
export function skipTrivia(source: string, offset: number): number {
	const trivia = /(?:\s|\/\*[^]*?\*\/|(?:\/\/|<!--|-->).*)*/y;
	trivia.lastIndex = offset;
	trivia.test(source);
	return trivia.lastIndex;
}
