import { defineConfig, type UserConfig } from 'tsdown';

const config: UserConfig = defineConfig({
	entry: ['src/index.ts'],
	format: 'esm',
	platform: 'node',
	target: 'node22.18',
	sourcemap: true,
	dts: true,
	fixedExtension: false,
});

export default config;
