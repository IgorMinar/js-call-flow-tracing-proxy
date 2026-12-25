import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import vm from 'node:vm';
import { instrument } from '../../src/instrument/instrument.ts';
import { parseWithMeriyah } from '../../src/instrument/parse-meriyah.ts';
import { parseWithOxc } from '../../src/instrument/parse-oxc.ts';
import { strip } from '../../src/instrument/strip.ts';
import { installTestRuntime, type TestRuntime } from '../../src/instrument/test-runtime.ts';
import type { ScriptKind } from '../../src/trace/types.ts';

const ASYNC_TIMEOUT_MS = 2_000;
const SYNC_TIMEOUT_MS = 20_000;

/** The result of one test in one mode, strict or sloppy. */
export interface TestResult {
	test: string;
	/** `ok`, or how the original test failed. */
	original: string;
	instrumented: string;
	/** Reasons why the instrumentation is wrong, even if the test passes. */
	problems: string[];
	/** Number of functions that were instrumented. */
	functions: number;
	usesUsing: boolean;
	/** Set when neither parser accepted the test. It then ran without instrumentation. */
	skipped: boolean;
}

interface Metadata {
	flags: Set<string>;
	includes: string[];
}

interface Mode {
	instrumented: boolean;
	/** Also use the options that record values: `values`, and `focus` for all functions. */
	values: boolean;
}

/** Runs a test262 file with and without instrumentation, in all the modes that its flags ask for. */
export async function runTest(checkout: string, file: string, values: boolean): Promise<TestResult[]> {
	const source = readFileSync(file, 'utf8');
	const metadata = readMetadata(source);
	const { flags } = metadata;
	const sources: { name: string; source: string }[] = [];
	const name = path.relative(path.join(checkout, 'test'), file);
	if (!flags.has('onlyStrict')) sources.push({ name, source });
	if (!['module', 'raw', 'noStrict'].some((flag) => flags.has(flag))) {
		sources.push({ name: `${name} (strict)`, source: `"use strict";\n${source}` });
	}

	const results: TestResult[] = [];
	for (const { name, source } of sources) {
		let result = await compare(name, source);
		// On a busy machine, a test can take too long. A difference only counts if it happens again.
		if (result.original !== result.instrumented) result = await compare(name, source);
		results.push(result);
	}
	return results;

	async function compare(name: string, source: string): Promise<TestResult> {
		const original = new TestRun(checkout, file, metadata, { instrumented: false, values });
		const instrumented = new TestRun(checkout, file, metadata, { instrumented: true, values });
		return {
			test: name,
			original: await original.run(source),
			instrumented: await instrumented.run(source),
			problems: instrumented.findProblems(),
			functions: instrumented.functions,
			usesUsing: instrumented.usesUsing,
			skipped: instrumented.skipped,
		};
	}
}

function readMetadata(source: string): Metadata {
	const yaml = /\/\*---([^]*?)---\*\//.exec(source)?.[1] ?? '';
	const list = (key: string) => {
		const inline = new RegExp(`^${key}:\\s*\\[([^\\]]*)\\]`, 'm').exec(yaml)?.[1];
		if (inline !== undefined) return inline.split(',').map((item) => item.trim());
		const block = new RegExp(`^${key}:\\s*\\n((?:\\s+- .*\\n?)+)`, 'm').exec(yaml)?.[1] ?? '';
		return [...block.matchAll(/- (\S+)/g)].map((match) => match[1]!);
	};
	return { flags: new Set(list('flags')), includes: list('includes').filter(Boolean) };
}

const harnessScripts = new Map<string, vm.Script>();

/** One execution of a test in its own realm. */
class TestRun {
	functions = 0;
	usesUsing = false;
	skipped = false;
	readonly #checkout: string;
	readonly #file: string;
	readonly #metadata: Metadata;
	readonly #mode: Mode;
	readonly #context: vm.Context = vm.createContext({});
	readonly #runtimes: TestRuntime[] = [];
	readonly #modules = new Map<string, vm.SourceTextModule>();
	readonly #evaluations = new Map<vm.SourceTextModule, Promise<void>>();
	readonly #problems = new Set<string>();
	#mainSource = '';
	#printed: string | undefined;

	constructor(checkout: string, file: string, metadata: Metadata, mode: Mode) {
		this.#checkout = checkout;
		this.#file = file;
		this.#metadata = metadata;
		this.#mode = mode;
	}

	async run(source: string): Promise<string> {
		const { flags, includes } = this.#metadata;
		this.#mainSource = source;
		try {
			this.#prepareRealm(this.#context);
			if (!flags.has('raw')) {
				const defaults = ['assert.js', 'sta.js', ...(flags.has('async') ? ['doneprintHandle.js'] : [])];
				for (const name of [...defaults, ...includes]) this.#harnessScript(name).runInContext(this.#context);
			}
			if (flags.has('module')) await this.#evaluateModule(this.#loadModule(this.#file, source));
			else this.#runScript(source, this.#context);
			if (flags.has('async')) await this.#waitForAsyncTest();
			return 'ok';
		} catch (error) {
			const { name, message } = (error ?? {}) as Partial<Error>;
			return `${name ?? String(error)}: ${String(message).slice(0, 200)}`;
		}
	}

	findProblems(): string[] {
		for (const { events } of this.#runtimes) {
			for (const [type, , detail] of events) if (type === 'error') this.#problems.add(String(detail));
		}
		return [...this.#problems];
	}

	#prepareRealm(context: vm.Context): object {
		if (this.#mode.instrumented) {
			const runtime = installTestRuntime(context);
			runtime.instrumentEval = (code) => this.#instrument(code, 'eval');
			this.#runtimes.push(runtime);
		}
		context['print'] = (message: unknown) => {
			this.#printed = String(message);
		};
		context['$262'] = {
			global: vm.runInContext('globalThis', context),
			evalScript: (code: string) => this.#runScript(code, context),
			createRealm: () => this.#prepareRealm(vm.createContext({})),
			detachArrayBuffer: (buffer: ArrayBuffer) => structuredClone(buffer, { transfer: [buffer] }),
			gc() {
				throw new Error('No garbage collection');
			},
		};
		return context['$262'];
	}

	#harnessScript(name: string): vm.Script {
		let script = harnessScripts.get(name);
		if (!script) {
			script = new vm.Script(readFileSync(path.join(this.#checkout, 'harness', name), 'utf8'), { filename: name });
			harnessScripts.set(name, script);
		}
		return script;
	}

	#runScript(source: string, context: vm.Context): unknown {
		const script = new vm.Script(this.#instrument(source, 'script'), {
			filename: this.#file,
			importModuleDynamically: (specifier) => this.#importModule(specifier, this.#file),
		});
		return script.runInContext(context, { timeout: SYNC_TIMEOUT_MS });
	}

	#loadModule(file: string, source: string = readFileSync(file, 'utf8')): vm.SourceTextModule {
		let module = this.#modules.get(file);
		if (!module) {
			module = new vm.SourceTextModule(this.#instrument(source, 'module'), {
				context: this.#context,
				identifier: file,
				importModuleDynamically: (specifier) => this.#importModule(specifier, file),
			});
			this.#modules.set(file, module);
		}
		return module;
	}

	async #importModule(specifier: string, referrer: string): Promise<vm.SourceTextModule> {
		const module = this.#loadModule(path.resolve(path.dirname(referrer), specifier));
		await this.#evaluateModule(module);
		return module;
	}

	/** A module can be imported again while it's being linked or evaluated, but only evaluated once. */
	#evaluateModule(module: vm.SourceTextModule): Promise<void> {
		let evaluation = this.#evaluations.get(module);
		if (!evaluation) {
			evaluation = this.#linkAndEvaluate(module);
			this.#evaluations.set(module, evaluation);
		}
		return evaluation;
	}

	async #linkAndEvaluate(module: vm.SourceTextModule): Promise<void> {
		if (module.status === 'unlinked') {
			await module.link((specifier, { identifier }) =>
				this.#loadModule(path.resolve(path.dirname(identifier), specifier)),
			);
		}
		// It's not `linked` when it was evaluated as a dependency of another module.
		if (module.status !== 'linked') return;
		const timeout = sleep(ASYNC_TIMEOUT_MS, undefined, { ref: false }).then(() => {
			throw new Error('The module took too long');
		});
		await Promise.race([module.evaluate(), timeout]);
	}

	async #waitForAsyncTest(): Promise<void> {
		const start = performance.now();
		while (this.#printed === undefined && performance.now() - start < ASYNC_TIMEOUT_MS) {
			await sleep(performance.now() - start > 20 ? 10 : 0);
		}
		if (this.#printed !== 'Test262:AsyncTestComplete') throw new Error(this.#printed ?? 'The test took too long');
	}

	/** Instruments code in the way the proxy does, and checks what has to be true for any code. */
	#instrument(source: string, kind: ScriptKind): string {
		if (!this.#mode.instrumented) return source;
		const instrumentWith = (parse: typeof parseWithOxc) => {
			try {
				const program = parse(source, kind);
				const options = { kind, baseId: 0, values: this.#mode.values };
				const script = instrument(source, program, options);
				if (!this.#mode.values) return script;
				return instrument(source, program, { ...options, focus: script.functions.map(({ textHash }) => textHash) });
			} catch (error) {
				if (error instanceof SyntaxError) return undefined;
				throw error;
			}
		};
		const withOxc = instrumentWith(parseWithOxc);
		const withMeriyah = instrumentWith(parseWithMeriyah);
		const result = withOxc ?? withMeriyah;
		if (!result) {
			// Some tests check that `eval()` rejects invalid code. That isn't a gap in the instrumentation.
			this.skipped ||= source === this.#mainSource;
			return source;
		}
		if (withOxc && withMeriyah) {
			if (withOxc.code !== withMeriyah.code) this.#problems.add('the parsers lead to different code');
			if (JSON.stringify(withOxc.functions) !== JSON.stringify(withMeriyah.functions)) {
				this.#problems.add('the parsers lead to different function records');
			}
			if (JSON.stringify(withOxc.probes) !== JSON.stringify(withMeriyah.probes)) {
				this.#problems.add('the parsers lead to different probes');
			}
		}
		if (strip(result.code) !== source) this.#problems.add('strip() does not return the original');
		this.functions += result.functions.length;
		this.usesUsing ||= /__ftUA?\(/.test(result.code);
		return result.code;
	}
}
