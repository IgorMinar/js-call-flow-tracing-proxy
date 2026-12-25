/** The script of the instrumentation threads. `service.ts` starts it. */
import { parentPort } from 'node:worker_threads';
import type { FunctionRecord } from '../trace/types.ts';
import { instrument, type InstrumentOptions, type Probe } from './instrument.ts';
import { parseWithMeriyah } from './parse-meriyah.ts';

export interface InstrumentJob extends InstrumentOptions {
	source: string;
	/** Skip the parser that is native code, because it crashed. */
	onlyMeriyah: boolean;
}

/** Has either the code and its functions, or an error. */
export interface InstrumentJobResult {
	code?: string;
	functions?: FunctionRecord[];
	warnings?: string[];
	probes?: Probe[] | undefined;
	error?: string;
}

/** Without its native code, for example on a rare platform, everything still works, but slower. */
const parseWithOxc = await import('./parse-oxc.ts').then(
	(module) => module.parseWithOxc,
	() => undefined,
);

parentPort?.on('message', (job: InstrumentJob) => parentPort!.postMessage(run(job)));

function run({ source, onlyMeriyah, ...options }: InstrumentJob): InstrumentJobResult {
	let error: unknown;
	// `parseWithOxc` rejects a few rare programs that browsers accept, so the other parser has the last word.
	for (const parse of [onlyMeriyah ? undefined : parseWithOxc, parseWithMeriyah]) {
		if (!parse) continue;
		try {
			const { code, functions, warnings, probes } = instrument(source, parse(source, options.kind), options);
			return { code, functions, warnings, probes };
		} catch (reason) {
			error = reason;
		}
	}
	if (error instanceof SyntaxError) return { error: `Syntax error: ${error.message}` };
	return { error: error instanceof Error ? error.message : String(error) };
}
