import type { Agent, Realm } from './agent.ts';
import { isCodeUrl, type CodeUrls } from './code-urls.ts';
import { serialize, type Connection } from './connection.ts';
import { instrumentMarkup, mayHaveHandlers, prependScript } from './markup.ts';
import { includes, slice, weakMapGet, weakMapSet } from './intrinsics.ts';

/**
 * Instruments the documents that the application writes into an iframe itself, with its `srcdoc`, or with a `blob:` or
 * `data:` URL. The proxy only sees documents that the browser requests.
 *
 * Browsers load the document again whenever one of these attributes changes. So unlike in other elements, the attribute
 * keeps the changed value, and only looks like the original.
 */
export interface FrameElements {
	/** Returns what `srcdoc` or `src` should be instead of a value. */
	instrument(iframe: Element, name: string, value: string): string;
	/** Returns what the application should see instead of the value of an attribute. */
	originalOf(iframe: object, value: unknown): unknown;
}

/** Matches URLs without code that does something, such as `javascript:void(0)`, which many links have. */
const EMPTY_CODE = /^\s*javascript:\s*(?:void\s*\(?\s*0\s*\)?)?\s*;?\s*$/i;

/** The browser runs the code of such a URL itself, without anything in between that could instrument it. */
export function warnAboutJavaScriptUrl(connection: Connection, url: string): void {
	if (!/^\s*javascript:/i.test(url) || EMPTY_CODE.test(url)) return;
	connection.sendMessage({
		type: 'warning',
		message: `The code in a javascript: URL isn't recorded: ${slice(url, 0, 100)}`,
	});
}

interface ChangedValue {
	original: string;
	current: string;
}

export function createFrameElements(agent: Agent, { nonce }: Realm, codeUrls: CodeUrls): FrameElements {
	const { dynamicCode, connection, log } = agent;
	const changed = new WeakMap<object, ChangedValue>();

	function instrumentDocument(html: string): string {
		return log.quietly(() => {
			const { script: _, ...config } = agent.config;
			const settings = serialize({ ...config, hasHandlers: mayHaveHandlers(html) });
			const runtime = `globalThis.__ftConfig=${settings};${agent.runtimeSource};document.currentScript.remove()`;
			const { html: instrumented } = instrumentMarkup(html, (code, kind) => dynamicCode.instrument(code, kind));
			return prependScript(instrumented, runtime, nonce);
		});
	}

	function instrument(name: string, value: string): string {
		if (name === 'srcdoc') return instrumentDocument(value);
		warnAboutJavaScriptUrl(connection, value);
		const content = isCodeUrl(value) ? codeUrls.read(value) : undefined;
		if (!content || !includes(content.type, 'html')) return value;
		return codeUrls.create(value, instrumentDocument(content.text), content.type);
	}

	return {
		instrument(iframe, name, value) {
			const current = instrument(name, value);
			if (current !== value) weakMapSet(changed, iframe, { original: value, current });
			return current;
		},
		originalOf(iframe, value) {
			const change = weakMapGet(changed, iframe);
			return change && value === change.current ? change.original : value;
		},
	};
}
