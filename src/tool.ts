import { readFileSync } from 'node:fs';

/** The name of the command. It isn't final. Apart from this constant, only `bin` in package.json has it. */
export const TOOL_NAME = 'js-call-flow-tracing-proxy';

/** package.json is one folder up from the sources and from the build. */
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
	version: string;
	engines: { node: string };
};

export const TOOL_VERSION: string = manifest.version;
/** For example `^22.21.0 || >=26.0.0`. */
export const SUPPORTED_NODE: string = manifest.engines.node;
