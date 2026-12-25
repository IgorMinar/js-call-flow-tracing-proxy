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
				const code = `export const bundleRuntime = async () => ${JSON.stringify(await bundleRuntime())};`;
				return { code, moduleType: 'js' };
			},
		},
	],
});

export default config;
