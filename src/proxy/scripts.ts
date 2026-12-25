/** Instruments scripts: finds out what they are, and puts the right code in front of them. */
import type { ScriptKind } from '../trace/types.ts';
import {
	decodeText,
	encodeChanged,
	encodingFromByteOrderMark,
	encodingFromContentType,
	isAsciiCompatible,
	normalizeEncoding,
	type DecodedText,
} from './charset.ts';
import type { Treatment } from './classify.ts';
import type { HintedKind } from './documents.ts';
import { prependToScript, type PageScripts } from './page-scripts.ts';
import type { InstrumentRequest, InstrumentService } from './types.ts';

type FileKind = Extract<ScriptKind, 'script' | 'module'>;

export interface ScriptFile {
	url: string;
	bytes: Buffer;
	contentType: string | undefined;
	treatment: Extract<Treatment, 'script' | 'worker' | 'service-worker'>;
	/** From the elements that load the script, or because another script imports it. */
	kind: HintedKind | undefined;
	/** `Sec-Fetch-Mode` */
	mode: string | undefined;
	/** From the element that loads the script, or from its document. */
	fallbackEncoding: string | undefined;
	/** The `SourceMap` header. */
	sourceMapUrl?: string | undefined;
}

const BYTE_ORDER_MARK = Buffer.from('\ufeff');

export class ScriptInstrumenter {
	readonly #service: InstrumentService;
	readonly #pageScripts: PageScripts;
	/** URL of the runtime for module workers, relative to the origin. */
	readonly #runtimePath: string;
	readonly #warn: (message: string) => void;

	constructor(options: {
		service: InstrumentService;
		pageScripts: PageScripts;
		runtimePath: string;
		warn: (message: string) => void;
	}) {
		this.#service = options.service;
		this.#pageScripts = options.pageScripts;
		this.#runtimePath = options.runtimePath;
		this.#warn = options.warn;
	}

	/** Instruments code that is part of a document. Returns undefined when the original has to be used. */
	async instrumentInline(request: InstrumentRequest): Promise<string | undefined> {
		return (await this.#instrument(request, [request.kind]))?.code;
	}

	/** Instruments a file. Returns undefined when the original has to be used. */
	async instrumentFile(file: ScriptFile): Promise<Buffer | undefined> {
		const markedEncoding = encodingFromByteOrderMark(file.bytes);
		const decoded = decodeScript(file, markedEncoding);
		const { text, encoding } = decoded;
		if (text.trim() === '' || isJson(text)) return undefined;

		const { url, sourceMapUrl } = file;
		const request = { source: text, url, kind: 'script', ...(sourceMapUrl && { sourceMapUrl }) } as const;
		const result = await this.#instrument(request, possibleKinds(file, text));
		if (!result) return undefined;
		const code = this.#addPrefix(result.code, result.kind, file.treatment);
		// A mark overrides all other declarations, so it works for any script that can't keep its encoding.
		if (!isAsciiCompatible(encoding)) return Buffer.concat([BYTE_ORDER_MARK, Buffer.from(code)]);
		const bytes = encodeChanged(code, decoded);
		if (!bytes) {
			this.#warn(`${url} runs without instrumentation: it can't be changed in ${encoding}`);
			return undefined;
		}
		return markedEncoding ? Buffer.concat([BYTE_ORDER_MARK, bytes]) : bytes;
	}

	#addPrefix(code: string, kind: FileKind, treatment: ScriptFile['treatment']): string {
		const { guard, worker, serviceWorker } = this.#pageScripts;
		if (treatment === 'script') return prependToScript(guard, code, kind);
		// Browsers treat a service worker without a `fetch` listener differently, so don't be the one who adds it.
		const mayHandleRequests = treatment === 'service-worker' && /fetch|import/i.test(code);
		if (kind === 'script') return prependToScript(mayHandleRequests ? serviceWorker : worker, code, kind);
		// Imports run before the module that has them, so a prefix would come too late. The first import runs first.
		const url = this.#runtimePath + (mayHandleRequests ? '?service-worker' : '');
		return prependToScript(`import${JSON.stringify(url)};`, code, kind);
	}

	/** Tries the kinds in turn, because a script that isn't valid as one kind can be valid as the other. */
	async #instrument<Kind extends ScriptKind>(
		request: InstrumentRequest,
		kinds: Kind[],
	): Promise<{ code: string; kind: Kind } | undefined> {
		const position = request.inline ? ` (line ${request.inline.line})` : '';
		let reason = 'unknown';
		for (const kind of kinds) {
			try {
				const { code, skipped, warnings = [] } = await this.#service.instrument({ ...request, kind });
				for (const warning of warnings) this.#warn(`${request.url}${position}: ${warning}`);
				if (skipped === undefined) return { code, kind };
				reason = skipped;
			} catch (error) {
				reason = String(error);
			}
		}
		this.#warn(`${request.url}${position} runs without instrumentation: ${reason}`);
		return undefined;
	}
}

function decodeScript(file: ScriptFile, markedEncoding: string | undefined): DecodedText {
	const isAlwaysUtf8 = isKnownModule(file) || file.treatment !== 'script';
	const encoding =
		markedEncoding ??
		(isAlwaysUtf8 ? 'utf-8' : (encodingFromContentType(file.contentType) ?? normalizeEncoding(file.fallbackEncoding)));
	const markLength = markedEncoding === undefined ? 0 : markedEncoding === 'utf-8' ? 3 : 2;
	return decodeText(file.bytes.subarray(markLength), encoding);
}

/**
 * The browser doesn't say whether it loads a classic script or a module. When nothing else tells, use what the text looks
 * like, and keep the other kind as a second attempt. A script that could be both has to be instrumented as a classic one,
 * because that also works in a module, but not the other way around.
 */
function possibleKinds(file: ScriptFile, text: string): FileKind[] {
	if (isKnownModule(file)) return ['module'];
	// A script that is preloaded without CORS can still be used as a module later.
	if (hasModuleSyntax(text)) return ['module', 'script'];
	const { kind, mode } = file;
	const canBeModule = kind !== 'script' && mode !== 'no-cors' && /\bawait\b|\bimport\.meta\b/.test(text);
	return canBeModule ? ['script', 'module'] : ['script'];
}

/** Browsers only load modules with CORS. */
function isKnownModule({ kind, mode }: ScriptFile): boolean {
	return kind === 'module' && mode !== 'no-cors';
}

/** True when a script has `import` or `export` statements. */
function hasModuleSyntax(text: string): boolean {
	if (!/\b(import|export)\b/.test(text)) return false;
	const stringsAndComments = /"(?:[^"\\\n]|\\[^])*"|'(?:[^'\\\n]|\\[^])*'|`(?:[^`\\]|\\[^])*`|\/\/.*|\/\*[^]*?\*\//g;
	const code = text.replace(stringsAndComments, (match) => (match.startsWith('/') ? ' ' : '""'));
	return (
		/(?:^|[;}\s])import\s*(?:""|[\w$*{][^;()]*\bfrom\s*"")/.test(code) ||
		/(?:^|[;}\s])export\s*(?:[{*]|(?:default|const|let|var|function|class|async)\b)/.test(code)
	);
}

/** Some servers send JSON as JavaScript. An application that fetches it expects JSON, not a script. */
function isJson(text: string): boolean {
	if (!/^\s*[[{"]/.test(text)) return false;
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}
