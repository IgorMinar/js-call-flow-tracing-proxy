/** Simple versions of the instrumentation, the runtime and the recorder. They show which scripts ran instrumented. */
import type { LookupFunction } from 'node:net';
import { parseSync } from 'oxc-parser';
import { hookNames } from '../../instrument/insertions.ts';
import type { InstrumentRequest, InstrumentService, ProxyOptions, TraceSink } from '../types.ts';
import type { UpstreamSettings } from '../upstream.ts';

/** Leads to the test server for every host name. */
const lookup: LookupFunction = (_host, options, callback) => {
	if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
	else callback(null, '127.0.0.1', 4);
};

/** Settings for a proxy that finds the hosts of the test server, and that ignores the proxy settings of this machine. */
export const testUpstream: UpstreamSettings = { lookup, env: {} };

export interface TestTools extends Pick<ProxyOptions, 'instrumenter' | 'sink' | 'runtime' | 'insecureUpstreams'> {
	/** The scripts that the proxy instrumented. */
	instrumented: InstrumentRequest[];
	/** What the runtime sent: `<agent> <kind> <url>` for each instrumented script that ran. */
	messages: (string | Uint8Array)[];
	warnings: string[];
}

export function createTestTools(): TestTools {
	const instrumented: InstrumentRequest[] = [];
	const messages: (string | Uint8Array)[] = [];
	const warnings: string[] = [];

	const instrumenter: InstrumentService = {
		async instrument(request) {
			const { source, kind, url } = request;
			const isHandler = kind === 'handler';
			const { errors } = parseSync(url, isHandler ? `function handler(event) {${source}\n}` : source, {
				lang: 'js',
				sourceType: kind === 'module' ? 'module' : 'script',
			});
			if (errors.length > 0) return { code: source, baseId: 0, functions: [], skipped: String(errors[0]?.message) };
			instrumented.push(request);
			const call = `__ftE(${JSON.stringify(`${kind} ${url}`)});`;
			// Handlers often end with `return false`.
			return { code: isHandler ? call + source : `${source}\n;${call}`, baseId: 0, functions: [] };
		},
		close: async () => {},
	};
	const sink: TraceSink = {
		connect: () => ({ message: (data) => void messages.push(data), close: () => {} }),
		warn: (message) => void warnings.push(message),
	};
	return {
		instrumented,
		messages,
		warnings,
		instrumenter,
		sink,
		runtime: { code: `(${testRuntime})(globalThis);` },
		insecureUpstreams: ['app.test', 'cdn.test'],
	};
}

/** Runs in the page. */
const testRuntime: string = `(global) => {
	const { path, agent } = global.__ftConfig;
	delete global.__ftConfig;
	global.reservedPath = path;
	const base = global.origin === 'null' ? document.baseURI : global.origin;
	const url = new URL(path + '/ws?agent=' + Math.random(), base).href.replace('http', 'ws');
	let socket;
	const waiting = [];
	const send = (message) => {
		if (!socket) {
			socket = new WebSocket(url);
			socket.onopen = () => waiting.splice(0).forEach((message) => socket.send(message));
		}
		if (socket.readyState === 1) socket.send(message);
		else waiting.push(message);
	};
	for (const name of '${hookNames().join(' ')}'.split(' ')) global[name] = (token, value) => value;
	global.__ftE = (script) => send(agent + ' ' + script);
}`;
