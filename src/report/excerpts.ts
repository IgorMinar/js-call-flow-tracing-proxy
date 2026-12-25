import type { SourceText } from './source-maps.ts';

/** A few lines of source code around a position. */
export interface ExcerptLine {
	/** 1-based line in the file. */
	line: number;
	/**
	 * The text to show, with `…` where it was cut. Every second part is what to point at, as in
	 * `['if (isNew) ', 'render', '(cart);']`. Lines with one part are context.
	 */
	parts: string[];
}

export interface ExcerptOptions {
	/** Number of lines of context. */
	before: number;
	after: number;
	/** Longer lines, which are common in minified code, are cut to this many characters. */
	width: number;
}

/** Part of a source text to point at. */
export interface SourceRange {
	offset: number;
	length: number;
}

/** The lines around the first range. Other ranges are marked when they're in the same lines. */
export function excerpt(text: SourceText, ranges: readonly SourceRange[], options: ExcerptOptions): ExcerptLine[] {
	const [focus] = ranges;
	if (!focus) return [];

	const target = text.positionAt(focus.offset);
	const firstLine = Math.max(1, target.line - options.before);
	// Most files end with a line break. The empty line after it isn't worth showing.
	const lineCount = text.line(text.lineCount) === '' ? text.lineCount - 1 : text.lineCount;
	const lastLine = Math.min(lineCount, target.line + options.after);
	const lines: ExcerptLine[] = [];
	for (let line = firstLine; line <= lastLine; line++) {
		const content = text.line(line);
		const lineStart = text.offsetAt(line, 1);
		const cut = cutLine(content, line === target.line ? target.column - 1 : 0, options.width);
		const parts: string[] = [];
		let position = 0;
		for (const range of ranges.toSorted((x, y) => x.offset - y.offset)) {
			const start = Math.max(range.offset - lineStart - cut.removed, cut.prefix);
			const end = Math.min(range.offset + range.length - lineStart - cut.removed, cut.text.length - cut.suffix);
			if (start >= end || start < position) continue;
			parts.push(cut.text.slice(position, start), cut.text.slice(start, end));
			position = end;
		}
		lines.push({ line, parts: [...parts, cut.text.slice(position)] });
	}
	return lines;
}

interface CutLine {
	text: string;
	/** An offset in the line minus this is the offset in `text`. */
	removed: number;
	/** Length of the `…` at the start and the end. */
	prefix: number;
	suffix: number;
}

/** Cuts a long line to `width` characters around an offset, with more room after it than before it. */
function cutLine(line: string, offset: number, width: number): CutLine {
	if (line.length <= width) return { text: line, removed: 0, prefix: 0, suffix: 0 };

	const start = Math.min(Math.max(0, offset - Math.floor(width / 4)), line.length - width);
	const end = start + width;
	const prefix = start > 0 ? 1 : 0;
	const suffix = end < line.length ? 1 : 0;
	return {
		text: (prefix ? '…' : '') + line.slice(start + prefix, end - suffix) + (suffix ? '…' : ''),
		removed: start,
		prefix,
		suffix,
	};
}

/** Offsets of the calls to a function inside a part of the text, such as `render` in `app.render(cart)`. */
export function findCalls(text: string, start: number, end: number, functionName: string): SourceRange[] {
	const name = /[\p{ID_Continue}$]+$/u.exec(functionName)?.[0];
	if (!name) return [];

	const pattern = new RegExp(
		`(?<![\\p{ID_Continue}$])(?<!function\\s+)${name.replaceAll('$', '\\$')}(?=\\s*(?:\\?\\.\\s*)?[(\`])`,
		'gu',
	);
	return Array.from(text.slice(start, end).matchAll(pattern), (match) => ({
		offset: start + match.index,
		length: name.length,
	}));
}
