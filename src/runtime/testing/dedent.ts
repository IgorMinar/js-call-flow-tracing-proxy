/** Removes the indentation that a template literal has because of the code around it. */
export function dedent(text: string): string {
	const lines = text.replace(/^\n|\n\s*$/g, '').split('\n');
	const indentation = Math.min(...lines.map((line) => /^\t*/.exec(line)![0].length));
	return lines.map((line) => line.slice(indentation).replaceAll('\t', '  ')).join('\n');
}
