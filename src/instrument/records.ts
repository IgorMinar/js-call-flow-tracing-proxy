import { withoutContentHash } from '../trace/names.ts';
import type { FunctionRecord } from '../trace/types.ts';
import { Hash } from './hash.ts';
import { forEachChild, SYNTAX, type Node } from './syntax.ts';

/** Sets the lines and columns of functions, which must be sorted by `start`. */
export function setPositions(source: string, functions: FunctionRecord[]): void {
	const lineBreak = /\r\n|[\n\r\u2028\u2029]/g;
	let line = 1;
	let lineStart = 0;
	let nextLineStart = 0;
	const findNextLine = () => {
		nextLineStart = lineBreak.test(source) ? lineBreak.lastIndex : Infinity;
	};
	findNextLine();
	for (const fn of functions) {
		while (nextLineStart <= fn.start) {
			line++;
			lineStart = nextLineStart;
			findNextLine();
		}
		fn.line = line;
		fn.column = fn.start - lineStart + 1;
	}
}

/**
 * Sets the text hashes of functions, which must be sorted by `start`, with an outer function before the functions
 * inside it.
 *
 * The hash of a function covers the text between its nested functions, and their hashes. Two functions with the same
 * text still get the same hash, and each character is only read once, however deep the functions are nested.
 */
export function setTextHashes(source: string, functions: FunctionRecord[]): void {
	const open: { fn: FunctionRecord; hash: Hash; position: number }[] = [];
	const closeUntil = (offset: number) => {
		for (let current = open.at(-1); current && current.fn.end <= offset; current = open.at(-1)) {
			open.pop();
			current.fn.textHash = current.hash.add(source, current.position, current.fn.end).digest();
			const outer = open.at(-1);
			if (!outer) return;
			outer.hash.add(current.fn.textHash);
			outer.position = current.fn.end;
		}
	};
	for (const fn of functions) {
		closeUntil(fn.start);
		const outer = open.at(-1);
		outer?.hash.add(source, outer.position, fn.start);
		open.push({ fn, hash: new Hash(), position: fn.start });
	}
	closeUntil(Infinity);
}

/** The syntax of each node type as numbers, so that hashing a node doesn't have to read its type's name. */
const TYPE_CODES: Readonly<Record<string, number>> = Object.fromEntries(
	Object.keys(SYNTAX).map((type) => [type, parseInt(new Hash().add(type).digest().slice(8), 16) | 0]),
);

/**
 * Sets the shape hashes of functions. `nodes` has the syntax node of each function.
 *
 * A shape is the sequence of node types, operators, property names and literals in a function. It leaves out the names
 * of variables, parameters, labels and private members, because a minifier can change them, and the content hashes in
 * file names, because they change with every build. Of a function inside the function, it only says that there is one.
 */
export function setShapeHashes(source: string, functions: FunctionRecord[], nodes: readonly Node[]): void {
	const kinds = new Map(nodes.map((node, index) => [node, functions[index]!.kind]));

	for (const [index, node] of nodes.entries()) {
		const hash = new Hash().add(functions[index]!.kind);
		const visit = (child: Node) => {
			const kind = kinds.get(child);
			if (kind) hash.add(kind);
			else addNode(child);
		};
		const addNode = (node: Node) => {
			const { type } = node;
			// Whether an expression has parentheses often depends on the minifier.
			if (type === 'ParenthesizedExpression') return visit(node.expression);
			hash.addNumber(TYPE_CODES[type] ?? 0);
			const syntax = SYNTAX[type];
			if (syntax?.details) for (const detail of syntax.details) hash.add(String(node[detail]));
			if (type === 'Literal') hash.add(literalText(source, node));
			else if (type === 'TemplateElement') hash.add(withoutFileVersion(node.value.raw));
			else if (type === 'MetaProperty') hash.add(node.property.name);

			const name = propertyName(node);
			if (name === undefined) return forEachChild(node, visit);
			hash.add(name);
			forEachChild(node, (child) => {
				if (child !== node.key && child !== node.property) visit(child);
			});
		};
		addNode(node);
		functions[index]!.shapeHash = hash.digest();
	}
}

/** The name in `object.name`, `{ name: value }` and `class { name() {} }`, if it's a fixed name. */
function propertyName(node: Node): string | undefined {
	const key: Node | undefined = node.type === 'MemberExpression' ? node.property : node.key;
	if (!key || node.computed) return undefined;
	if (key.type === 'Identifier') return key.name;
	return key.type === 'Literal' && typeof key.value === 'string' ? key.value : undefined;
}

/** The names of other files of a build, such as in `import('./help-yMaNUmvt.js')`, without their content hashes. */
function withoutFileVersion(text: string): string {
	return FILE_NAME.test(text) ? withoutContentHash(text) : text;
}

const FILE_NAME = /^[^\s?#]{1,500}\.(?:[cm]?js|css|json|wasm)$/;

/** The text of a literal, without the differences that a minifier can introduce: `1e3` and `1000`, or `'a'` and `"a"`. */
function literalText(source: string, literal: Node): string {
	switch (typeof literal.value) {
		case 'string':
			return withoutFileVersion(source.slice(literal.start + 1, literal.end - 1));
		case 'number':
			return String(literal.value);
		default:
			return source.slice(literal.start, literal.end);
	}
}
