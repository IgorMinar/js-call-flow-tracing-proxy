import { AnyMap, type TraceMap } from '@jridgewell/trace-mapping';

/** Parses a source map. A broken one is as good as none, because everything still has a position in the served file. */
export function parseSourceMap(json: string): TraceMap | undefined {
	try {
		// Some servers put `)]}'` in front of JSON, which the source map specification allows.
		return new AnyMap(json.replace(/^\)\]\}[^\n]*\n/, ''));
	} catch {
		return undefined;
	}
}
