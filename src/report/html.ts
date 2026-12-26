import { createHash } from 'node:crypto';
import type { DiffReport } from '../diff/types.ts';
import { TOOL_TITLE } from '../tool.ts';
import type { Recording } from '../trace/types.ts';
import { renderReport } from './html-client.ts';
import { type EditorOptions, ReportDataBuilder, type TreeLine } from './html-data.ts';
import { STYLE } from './html-style.ts';
import { INLINE_LOGO, LOGO } from './logo.ts';
import { ReportView } from './report-view.ts';

export type { EditorOptions, TreeLine } from './html-data.ts';

export interface HtmlReportOptions {
	/** The main heading, such as the name of the application. */
	title?: string;
	/** The recordings that were compared. Without them, the report has no source code. */
	recordings?: readonly Recording[];
	/**
	 * One execution tree of each version, to show what else ran around the first difference. Trees can be large: the
	 * report keeps the part around the first line with `differs`.
	 */
	trees?: { a: Iterable<TreeLine>; b: Iterable<TreeLine> };
	/** Adds links that open the application's source files in an editor. */
	editor?: EditorOptions;
}

/**
 * Renders the report as one HTML file that works without a network connection.
 *
 * ```ts
 * const html = formatHtml(report, {
 * 	title: 'Checkout',
 * 	recordings,
 * 	editor: { url: 'vscode://file{path}:{line}:{column}', root: '/home/me/shop' },
 * });
 * ```
 */
export function formatHtml(report: DiffReport, options: HtmlReportOptions = {}): string {
	const view = new ReportView(report, options.recordings ?? []);
	const data = new ReportDataBuilder(report, view, options.editor).build(options.trees, options.title);
	// The parser changes line breaks to `\n` before the browser checks the hashes of the policy.
	const style = STYLE.replaceAll('\r\n', '\n');
	const script = `(${renderReport.toString()})(JSON.parse(document.getElementById('data').textContent));`.replaceAll(
		'\r\n',
		'\n',
	);
	const policy = [
		"default-src 'none'",
		`script-src '${sha256(script)}'`,
		`style-src '${sha256(style)}'`,
		// The icon of the tab. An image in the page itself can't send anything.
		'img-src data:',
		"base-uri 'none'",
		"form-action 'none'",
	].join('; ');

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${TOOL_TITLE} execution comparison report</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(LOGO)}">
<style>${style}</style>
</head>
<body>
<header>${INLINE_LOGO}</header>
<main><noscript>Turn on JavaScript to see this report.</noscript></main>
<script type="application/json" id="data">${embeddedJson(data)}</script>
<script>${script}</script>
</body>
</html>
`;
}

/** Without a `<`, nothing in the data can end the script element or start a comment. */
function embeddedJson(data: unknown): string {
	return JSON.stringify(data).replaceAll('<', '\\u003c');
}

function sha256(text: string): string {
	return `sha256-${createHash('sha256').update(text).digest('base64')}`;
}
