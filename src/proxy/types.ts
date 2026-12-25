import type { Probe } from '../instrument/instrument.ts';
import type { RecorderMessage, RuntimeConfig } from '../runtime/protocol.ts';
import type { FunctionRecord, ScriptKind } from '../trace/types.ts';

export interface InstrumentRequest {
	source: string;
	kind: ScriptKind;
	url: string;
	inline?: { line: number; column: number };
	/** The `SourceMap` header, which can be relative to `url`. Most scripts have a comment in their source instead. */
	sourceMapUrl?: string;
}

export interface InstrumentResult {
	code: string;
	baseId: number;
	functions: FunctionRecord[];
	/** Set when the script couldn't be instrumented. `code` is then the original source. */
	skipped?: string;
	/** Why some of the calls in the script can't be recorded. */
	warnings?: string[];
	/** The expressions whose values are recorded. */
	probes?: Probe[];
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
	/** `send` sends a message to the runtime. It does nothing when the connection is closed. */
	connect(send: (message: RecorderMessage) => void): TraceConnection;
	warn(message: string): void;
}

export interface ProxyOptions {
	/** Defaults to a free port. */
	port?: number;
	/** Reverse mode: forward plain requests for this proxy's own address to this origin. */
	target?: string;
	instrumenter: InstrumentService;
	sink: TraceSink;
	/**
	 * The runtime's code. It's added to documents as an inline script, and to workers as a prefix. The options become
	 * part of its `RuntimeConfig`. By default, the clock is virtual and values aren't recorded.
	 */
	runtime: { code: string } & Partial<Omit<RuntimeConfig, 'path' | 'agent'>>;
	/** Scripts whose URL matches aren't instrumented. */
	exclude?: (url: string) => boolean;
	/** Delays each response to `fetch()` and `XMLHttpRequest` by up to 300 ms, at random. */
	varyLatency?: boolean;
	/** Hosts whose invalid upstream certificates are accepted. Loopback hosts always are. */
	insecureUpstreams?: string[];
	/**
	 * Only browsers that know these can use the proxy. By default, every program on this computer can. In reverse mode,
	 * the proxy's own address needs none.
	 */
	credentials?: ProxyCredentials;
}

export interface ProxyCredentials {
	username: string;
	password: string;
}

/** What the network is doing for an application. Times are like those of `performance.now()`. */
export interface NetworkActivity {
	/** When the requests started that don't have their complete response yet. */
	readonly openSince: Iterable<number>;
	/** When the last request got its complete response, or was canceled. */
	readonly lastEnd: number;
}

export interface ProxyHandle {
	port: number;
	/** `http://127.0.0.1:<port>`, for a browser's proxy setting, or to open directly in reverse mode. */
	url: string;
	/** For Chromium's `--ignore-certificate-errors-spki-list`. */
	caSpkiHash: string;
	/** The certificate authority's certificate, in PEM format. The key never leaves the process. */
	caCertificate: string;
	/** The credentials of the options. */
	credentials: ProxyCredentials | undefined;
	/** True once a document went through the proxy. Used to detect browsers that bypass it. */
	sawDocument(): boolean;
	/** Why the document of this URL couldn't be loaded, if the browser got the proxy's own error page instead. */
	loadFailure(url: string): string | undefined;
	/** The requests of applications, without WebSockets and what the recording itself needs. */
	network: NetworkActivity;
	close(): Promise<void>;
}
