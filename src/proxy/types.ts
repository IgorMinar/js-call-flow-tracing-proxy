import type { FunctionRecord, ScriptKind } from '../trace/types.ts';

export interface InstrumentRequest {
	source: string;
	kind: ScriptKind;
	url: string;
	inline?: { line: number; column: number };
}

export interface InstrumentResult {
	code: string;
	baseId: number;
	functions: FunctionRecord[];
	/** Set when the script couldn't be instrumented. `code` is then the original source. */
	skipped?: string;
}

/** Instruments scripts and remembers them for the recording. The same source and kind always give the same output. */
export interface InstrumentService {
	instrument(request: InstrumentRequest): Promise<InstrumentResult>;
	close(): Promise<void>;
}

/** Receives what the runtime sends. One connection per agent. */
export interface TraceConnection {
	/** Text frames carry JSON control messages, binary frames carry events (see src/runtime/protocol.ts). */
	message(data: string | Uint8Array): void;
	close(): void;
}

export interface TraceSink {
	connect(): TraceConnection;
	warn(message: string): void;
}

export interface ProxyOptions {
	/** Defaults to a free port. */
	port?: number;
	/** Reverse mode: forward plain requests for this proxy's own address to this origin. */
	target?: string;
	instrumenter: InstrumentService;
	sink: TraceSink;
	/** The runtime's code. It's added to documents as an inline script, and to workers as a prefix. */
	runtime: { code: string };
	/** Scripts whose URL matches aren't instrumented. */
	exclude?: (url: string) => boolean;
	/** Hosts whose invalid upstream certificates are accepted. Loopback hosts always are. */
	insecureUpstreams?: string[];
}

export interface ProxyHandle {
	port: number;
	/** `http://127.0.0.1:<port>`, for a browser's proxy setting, or to open directly in reverse mode. */
	url: string;
	/** For Chromium's `--ignore-certificate-errors-spki-list`. */
	caSpkiHash: string;
	/** The certificate authority's certificate, in PEM format. The key never leaves the process. */
	caCertificate: string;
	/** True once a document went through the proxy. Used to detect browsers that bypass it. */
	sawDocument(): boolean;
	close(): Promise<void>;
}
