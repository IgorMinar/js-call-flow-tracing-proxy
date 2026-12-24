import { parse, print, types } from 'recast';

export function transform(code: string, sourceFileName: string): { code: string; sourceMap: string } {
	const start = Date.now();
	const ast = parse(code, {
		sourceFileName: sourceFileName,
	});

	instrument(ast.program, sourceFileName);

	const transformed = print(ast, {
		sourceMapName: sourceFileName,
	});

	console.log(`Transformed ${sourceFileName} in ${Date.now() - start}ms`);
	return {
		code: transformed.code,
		sourceMap: transformed.map,
	};
}

function instrument(program: types.ASTNode, sourceFileName: string) {
	types.visit(program, {
		visitFunctionDeclaration(path) {
			const name = path.node.id?.name as string | undefined;
			const functionEntryLog = types.builders.callStatement.from({
				callee: types.builders.identifier.from({ name: 'console.debug' }),
				arguments: [
					types.builders.literal.from({
						value: `${sourceFileName}: → ${name}@${path.node.loc?.start.line}:${path.node.loc?.start.column}`,
					}),
				],
			});

			const functionDeclaration = path.node;

			functionDeclaration.body.body.unshift(functionEntryLog);
			this.traverse(path);
		},
	});
}
