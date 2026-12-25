import { readFileSync } from 'node:fs';

/** The name of the command. It isn't final. Apart from this constant, only `bin` in package.json has it. */
export const TOOL_NAME = 'js-call-flow-tracing-proxy';

/** The version in package.json, which is one folder up from the sources and from the build. */
export const TOOL_VERSION: string = (
	JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;
