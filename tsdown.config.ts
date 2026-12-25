import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type UserConfig } from 'tsdown';
import { bundleRuntime } from './src/runtime/bundle.ts';

const RUNTIME_BUNDLER = fileURLToPath(new URL('./src/runtime/bundle.ts', import.meta.url));

const config: UserConfig = defineConfig({
	entry: {
		index: 'src/index.ts',
		cli: 'src/cli.ts',
		// The instrumenter runs this file in its threads, and finds it by this name.
		'instrument-worker': 'src/instrument/worker.ts',
	},
	format: 'esm',
	platform: 'node',
	target: 'node22.21',
	sourcemap: true,
	dts: { entry: 'src/index.ts' },
	fixedExtension: false,
	plugins: [
		{
			// Without a build, the runtime is bundled when it's needed. The package has the result, and needs no bundler.
			name: 'prebuilt-runtime',
			async load(id) {
				if (id !== RUNTIME_BUNDLER) return null;
				// The runtime contains this parser, and whoever gets a copy has to get its license, too.
				const license = readFileSync(new URL('./node_modules/meriyah/LICENSE.md', import.meta.url), 'utf8');
				const runtime = JSON.stringify(await bundleRuntime());
				return {
					code: `/*! The runtime contains meriyah.\n\n${license}*/\nexport const bundleRuntime = async () => ${runtime};`,
					moduleType: 'js',
				};
			},
		},
	],
});

export default config;
