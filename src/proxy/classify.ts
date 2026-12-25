/** Decides what the proxy does with a response. */

/** What the browser says about a request. */
export interface RequestContext {
	/** `Sec-Fetch-Dest`. Missing on plain HTTP, except on localhost. */
	destination: string | undefined;
	/** `Sec-Fetch-Mode`. Missing in the same cases. */
	mode: string | undefined;
	/** The browser is loading a document, for a window or an iframe. */
	isNavigation: boolean;
	/** The response can become a document, now or later. */
	isDocument: boolean;
	/** The application asked for the response itself, for example with `fetch()`, and is going to read it. */
	isData: boolean;
}

export interface ResponseContext {
	status: number;
	contentType: string | undefined;
	/** `X-Content-Type-Options: nosniff` */
	noSniff: boolean;
	/** `Content-Disposition: attachment` */
	isDownload: boolean;
}

export type Treatment =
	/** Instrument the scripts in the HTML, and add the runtime. */
	| 'document'
	/** Instrument the scripts in the HTML. An existing document is going to use them, as far as anyone can tell. */
	| 'fragment'
	/** Instrument the script. */
	| 'script'
	/** Instrument the script, and add the runtime, because this is where a worker starts. */
	| 'worker'
	| 'service-worker'
	/** Send the original bytes. */
	| 'none';

const DOCUMENT_DESTINATIONS = new Set(['document', 'iframe', 'frame', 'embed', 'object', 'fencedframe']);
const WORKER_DESTINATIONS = new Set(['worker', 'sharedworker', 'serviceworker']);

const JAVASCRIPT_TYPE = /^(text|application)\/(x-)?(javascript1\.[0-5]|javascript|ecmascript|jscript|livescript)$/;
/** Classic scripts with any other type run, unless the response has `nosniff`. */
const NEVER_A_SCRIPT = /^(image|audio|video)\/|^text\/csv$|^application\/wasm$/;

export function describeRequest(
	headers: Record<string, string | string[] | undefined>,
	options: {
		fromServiceWorker: boolean;
		/** Whether a service worker can have forwarded the request. That removes the destination. */
		mayBeForwarded: boolean;
	},
): RequestContext {
	const destination = headers['sec-fetch-dest']?.toString();
	const mode = headers['sec-fetch-mode']?.toString();
	const isPrefetch = /prefetch/.test(String(headers['sec-purpose'] ?? headers['purpose'] ?? ''));
	const isNavigation =
		mode === 'navigate' ||
		// Only navigations have this header, also on plain HTTP, and also when a service worker forwards them.
		headers['upgrade-insecure-requests'] === '1' ||
		DOCUMENT_DESTINATIONS.has(destination ?? '');
	// A prefetched document, and one that a service worker puts in its cache, look like any other fetch().
	const isDocument = isNavigation || isPrefetch || options.fromServiceWorker;
	const isData = destination === 'empty' && !isDocument && !options.mayBeForwarded;
	return { destination, mode, isNavigation, isDocument, isData };
}

/** True when the response might be instrumented. Such a request must ask for the complete body. */
export function mayBeInstrumented({ destination, isDocument }: RequestContext): boolean {
	return isDocument || isScript(destination);
}

/** Whether the browser loads a script, for a page or for a worker. */
export function isScript(destination: string | undefined): boolean {
	return destination === 'script' || WORKER_DESTINATIONS.has(destination ?? '');
}

/**
 * Whether the browser could take the response from its cache for another use of the same URL, for which the proxy would
 * have sent another body.
 */
export function hasOtherUses(
	request: RequestContext,
	{ status, contentType }: Pick<ResponseContext, 'status' | 'contentType'>,
): boolean {
	// A response that is loaded in advance is there for another use. Without one, the browser would load it again.
	const isInAdvance = request.isDocument && !request.isNavigation;
	if (isInAdvance) return false;
	if (mayBeInstrumented(request)) return true;
	const isUnspecified = request.destination === undefined || request.destination === 'empty';
	const type = mimeType(contentType);
	return isUnspecified && (status === 304 || type === 'text/html' || JAVASCRIPT_TYPE.test(type));
}

export function chooseTreatment(request: RequestContext, response: ResponseContext): Treatment {
	const type = mimeType(response.contentType);
	const { destination, mode } = request;
	const { status } = response;
	if (status === 204 || status === 205 || status === 206 || (status >= 300 && status < 400)) return 'none';

	// The runtime instruments the text if the application runs it.
	if (request.isData) return 'none';

	const isUnspecified = destination === undefined || destination === 'empty';
	if (type === 'text/html' && destination !== 'script' && !WORKER_DESTINATIONS.has(destination ?? '')) {
		if (response.isDownload) return 'none';
		if (request.isDocument) return 'document';
		return isUnspecified ? 'fragment' : 'none';
	}

	const isError = status >= 400;
	if (isError) return 'none';
	const isJavaScript = JAVASCRIPT_TYPE.test(type);
	if (WORKER_DESTINATIONS.has(destination ?? '')) {
		if (!isJavaScript) return 'none';
		// The imports of a module worker have the worker's destination, too, but only the worker itself is same-origin.
		if (mode === 'cors') return 'script';
		return destination === 'serviceworker' ? 'service-worker' : 'worker';
	}
	if (destination === 'script') {
		return isJavaScript || (!response.noSniff && !NEVER_A_SCRIPT.test(type)) ? 'script' : 'none';
	}
	if (isUnspecified && isJavaScript) {
		// A service worker forwards requests without their destination. The mode still gives the start of a worker away.
		return destination === 'empty' && mode === 'same-origin' ? 'worker' : 'script';
	}
	return 'none';
}

export function mimeType(contentType: string | undefined): string {
	return (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
}
