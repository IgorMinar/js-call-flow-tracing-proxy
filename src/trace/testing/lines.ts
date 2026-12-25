/** Test helper: removes the indentation of a template literal, so that expected text can be indented like the code. */
export function lines(strings: TemplateStringsArray): string {
	const text = strings.raw[0]!.replace(/^\n/, '').replace(/\n\t*$/, '');
	const indentation = /^\t*/.exec(text)![0].length;
	return text
		.split('\n')
		.map((line) => line.slice(indentation))
		.join('\n');
}
