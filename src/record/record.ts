/** Records an application in a browser, as often as needed. */

import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { createInstrumentService, type RecordingInstrumentService } from '../instrument/service.ts';
import { startProxy } from '../proxy/proxy.ts';
import type { ProxyHandle } from '../proxy/types.ts';
import { hostWithoutBrackets, isLoopback } from '../proxy/upstream.ts';
import { bundleRuntime } from '../runtime/bundle.ts';
import { TOOL_NAME, TOOL_VERSION } from '../tool.ts';
import { defaultLabel } from '../trace/default-label.ts';
import { startBrowser, type BrowserName, type RunningBrowser } from './browsers.ts';
import { withPauses } from './pauses.ts';
import type { ObservedCall } from './observed-calls.ts';
import { Recorder, type Observation } from './recorder.ts';
import { describeScenarioError, QuietDetector, type Scenario } from './scenario.ts';
import { SourceMapLoader } from './source-maps.ts';

/** How to record. The same for all recordings that should be compared. */
export interface RecordingOptions {
	/** `chromium` by default. `chrome` is the Google Chrome that is installed on this computer. */
	browser?: BrowserName;
	/**
	 * Uses the application after it was loaded. By default, a recording ends when the application is quiet. When the
	 * scenario fails, the recording ends there, and `Recording.info.scenarioError` says why.
	 */
	scenario?: Scenario;
	/** Also record a type or a hash of each return value. Off by default, because it can reveal private data. */
	values?: boolean;
	/**
	 * On by default: the application sees a clock that stands still while its code runs. Otherwise code that measures time
	 * can take another path in each recording.
	 */
	virtualClock?: boolean;
	/** Scripts whose URL matches run unchanged, and aren't in the recording. */
	exclude?: (url: string) => boolean;
	/**
	 * Delays each response to `fetch()` and `XMLHttpRequest` by up to 300 ms, at random. If one version is always slower,
	 * a race between a response and a timer can always end in another way there. With this, it ends in both ways in both
	 * versions, so it counts as noise. Off by default, because it also hides what only happens after such a race.
	 */
	varyLatency?: boolean;
	/** Cancels the recording. The promise then rejects with the signal's reason, and only finished recordings stay. */
	signal?: AbortSignal;
	/** Called when a recording starts. */
	onProgress?: (progress: RecordingProgress) => void;
}

/** Which recording is being made. */
export interface RecordingProgress {
	label: string;
	url: string;
	/** Starts at 1. */
	run: number;
	runs: number;
}

export interface RecordOptions extends RecordingOptions {
	url: string;
	/** Names the mode, for example `without-fragments`. Host and path of the URL by default. */
	label?: string;
	/** How often to record. Once by default. To compare modes, record each one at least three times, and better five times. */
	runs?: number;
	/** The folder for the recordings, which are numbered. More recordings can be added later. `recordings/<label>` by default. */
	out?: string;
}

/** With fewer recordings, `compareRecordings()` can't tell real differences from noise in most applications. */
export const DEFAULT_RUNS = 5;

/**
 * Records an application, and returns the folders of the recordings.
 *
 * ```ts
 * const folders = await record({ url: 'http://localhost:3000', label: 'without', runs: 5 });
 * const recordings = folders.map(readRecording);
 * ```
 */
export async function record(options: RecordOptions): Promise<string[]> {
	const { runs = 1, url, label = labelOf(url) } = options;
	const { out = defaultFolder(label) } = options;
	return withTools(options, async (tools) => {
		const folders: string[] = [];
		for (let run = 1; run <= runs; run++) {
			options.onProgress?.({ label, url: withoutCredentials(url), run, runs });
			folders.push((await recordOnce(tools, options, { url, label, out })).folder);
		}
		return folders;
	});
}

export interface RecordBothOptions extends RecordingOptions {
	/** The URLs of the application in both modes. */
	a: string;
	b: string;
	/** Names the modes in reports, for example `{ a: 'before', b: 'after' }`. Without them, reports say A and B. */
	labels?: { a?: string | undefined; b?: string | undefined };
	/** How often to record each mode. Five times by default. */
	runs?: number;
	/** The folder for the recordings, which go to `a` and `b` in it. */
	out: string;
}

/**
 * Records an application in two modes, and returns the folders of the recordings. It takes turns, so that what changes
 * over time, such as the load of the computer, affects both in the same way.
 *
 * It fails if the scenario fails in both modes. When it only fails in one, that is a difference to look into.
 *
 * ```ts
 * const { a, b } = await recordBoth({ a: 'http://localhost:3000', b: 'http://localhost:4000', out: 'recordings' });
 * const report = compareRecordings(a.map(readRecording), b.map(readRecording));
 * ```
 */
export async function recordBoth(options: RecordBothOptions): Promise<{ a: string[]; b: string[] }> {
	const { runs = DEFAULT_RUNS, out } = options;
	// Finds a wrong address before anything is recorded.
	const labels = labelsOf(options);
	return withTools(options, async (tools) => {
		const folders = { a: [] as string[], b: [] as string[] };
		for (let run = 1; run <= runs; run++) {
			const scenarioErrors: string[] = [];
			const warnings = new Set<string>();
			for (const mode of ['a', 'b'] as const) {
				const url = options[mode];
				const label = labels[mode];
				options.onProgress?.({ label, url: withoutCredentials(url), run, runs });
				const recording = await recordOnce(tools, options, {
					url,
					label,
					out: path.join(out, mode),
				}).catch((error: unknown) => {
					options.signal?.throwIfAborted();
					throw new Error(`Can't record ${mode.toUpperCase()}, ${withoutCredentials(url)}`, { cause: error });
				});
				folders[mode].push(recording.folder);
				if (recording.scenarioError !== undefined) scenarioErrors.push(recording.scenarioError);
				for (const warning of recording.warnings) warnings.add(warning);
			}
			// Then it's probably the scenario that is wrong, and the other recordings would only take time.
			if (scenarioErrors.length === 2) {
				const [a, b] = scenarioErrors;
				const message = `The scenario fails in both versions. ${a === b ? a : `A: ${a}. B: ${b}`}`;
				throw new Error([message, ...[...warnings].map((warning) => `Warning: ${warning}`)].join('\n'));
			}
		}
		return folders;
	});
}

/** What happened in some functions, for each run of a version. */
export interface Observations {
	/** The values of their expressions. */
	a: Observation[][];
	b: Observation[][];
	/** What they did in each call. */
	calls: { a: ObservedCall[][]; b: ObservedCall[][] };
}

/**
 * Runs both versions again, and returns what happened in some functions, with the values of their expressions. The recordings
 * themselves are deleted, because the values can be private. The user of the scenario waits before each step this time.
 *
 * @param focus The text hashes of the functions.
 * @param inspect Gets the folders of the recordings before they are deleted.
 */
export async function observeBoth(
	options: RecordBothOptions,
	focus: readonly string[],
	inspect: (folders: { a: string[]; b: string[] }) => void = () => {},
): Promise<Observations> {
	const { runs = DEFAULT_RUNS, out } = options;
	const labels = labelsOf(options);
	const observations: Observations = { a: [], b: [], calls: { a: [], b: [] } };
	const folder = path.join(out, 'explain');
	const folders = { a: [] as string[], b: [] as string[] };
	try {
		await withTools(
			options,
			async (tools) => {
				for (let run = 1; run <= runs; run++) {
					for (const mode of ['a', 'b'] as const) {
						const url = options[mode];
						const label = labels[mode];
						options.onProgress?.({ label, url: withoutCredentials(url), run, runs });
						options.signal?.throwIfAborted();
						const recorded = await inNumberedFolder(folder, async (folder) => {
							const recorder = await recordInBrowser(tools, options, { url, label, folder, hasPauses: true });
							observations[mode].push(recorder.observations);
							observations.calls[mode].push(recorder.calls);
						});
						folders[mode].push(recorded);
					}
				}
			},
			focus,
		);
		inspect(folders);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
	return observations;
}

export interface ProxyRecordingOptions extends Omit<RecordingOptions, 'browser' | 'scenario' | 'onProgress'> {
	/** The address of an application, which is then also available at the address of the proxy. */
	target?: string;
	/** The port on this computer. A free one by default. */
	port?: number;
	/** `proxy` by default. */
	label?: string;
	/** The folder for the recording, which gets the next free number in it. `recordings/<label>` by default. */
	out?: string;
	/** Ends the recording. Other than for the functions above, that's how it's supposed to end. */
	signal: AbortSignal;
	/** Called when browsers can use the proxy. */
	onListening: (proxy: ProxyHandle) => void;
}

/** Records browsers that somebody else controls, and returns the folder of the recording. */
export async function recordProxy(options: ProxyRecordingOptions): Promise<string> {
	const { target, port, label = 'proxy', out = defaultFolder(label), signal, onListening } = options;
	const origin = target === undefined ? undefined : parseAddress(target).origin;
	return withTools(options, (tools) =>
		inNumberedFolder(out, async (folder) => {
			const { recorder, proxy } = await startRecording(tools, options, {
				folder,
				label,
				...(target !== undefined && { url: target }),
				...(origin !== undefined && { target: origin }),
				...(port !== undefined && { port }),
			});
			try {
				onListening(proxy);
				if (!signal.aborted) await once(signal, 'abort');
				await recorder.stop();
			} finally {
				await proxy.close();
			}
			if (!proxy.sawDocument()) {
				recorder.discard();
				throw new Error('Nothing was recorded, because no page was opened through the proxy');
			}
			await recorder.save();
		}),
	);
}

/** What several recordings share, so that they don't do the same work again. */
interface RecordingTools {
	instrumenter: RecordingInstrumentService;
	sourceMaps: SourceMapLoader;
	runtimeCode: string;
	focus?: readonly string[] | undefined;
}

/** Creates the tools for some recordings, and closes them afterwards. */
async function withTools<Result>(
	{ values = false }: RecordingOptions,
	use: (tools: RecordingTools) => Promise<Result>,
	focus?: readonly string[],
): Promise<Result> {
	const runtimeCode = await bundleRuntime();
	const instrumenter = createInstrumentService({ values, focus });
	const sourceMaps = new SourceMapLoader();
	try {
		return await use({ instrumenter, sourceMaps, runtimeCode, focus });
	} finally {
		sourceMaps.close();
		await instrumenter.close();
	}
}

/** Lets `make` create a recording in the next numbered folder of `out`, and returns that folder. */
async function inNumberedFolder(out: string, make: (folder: string) => Promise<void>): Promise<string> {
	const folder = createNumberedFolder(out);
	try {
		await make(folder);
		return folder;
	} catch (error) {
		// Nobody should mistake it for a recording.
		await rm(folder, { recursive: true, force: true });
		throw error;
	}
}

function createNumberedFolder(out: string): string {
	createPrivateFolder(out);
	const numbers = readdirSync(out).map((name) => (/^\d+$/.test(name) ? Number(name) : 0));
	for (let number = Math.max(0, ...numbers) + 1; ; number++) {
		const folder = path.join(out, String(number));
		try {
			// Creating it reserves the number, also when several processes record.
			mkdirSync(folder, { mode: PRIVATE });
			return folder;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		}
	}
}

/** Recordings have source code and addresses, which can contain personal data. So they're only for the current user. */
const PRIVATE = 0o700;

function createPrivateFolder(folder: string): void {
	const firstCreated = mkdirSync(folder, { recursive: true, mode: PRIVATE });
	const defaultRoot = path.resolve(DEFAULT_ROOT);
	if (firstCreated === undefined || path.resolve(firstCreated) !== defaultRoot) return;
	// The folder is usually in the repository of the application.
	writeFileSync(path.join(defaultRoot, '.gitignore'), '*\n');
}

interface RecordingTarget {
	folder: string;
	/** The address of the first page by default. */
	url?: string;
	label: string;
	/** Reverse mode: the origin of the application, which then runs at the address of the proxy. */
	target?: string;
	/** The port of the proxy. A free one by default. */
	port?: number;
	/** Whether the proxy only works for browsers that know its password. */
	hasPassword?: boolean;
}

/** Starts a proxy, and a recorder that gets its events. */
async function startRecording(
	{ instrumenter, sourceMaps, runtimeCode, focus }: RecordingTools,
	{ values = false, virtualClock = true, varyLatency = false, exclude }: RecordingOptions,
	target: RecordingTarget,
): Promise<{ recorder: Recorder; proxy: ProxyHandle }> {
	const { folder, url, label, target: origin, port, hasPassword = false } = target;
	/** The proxy's own addresses. They have another port in each recording, so the recording gets the target's instead. */
	let localOrigin: RegExp | undefined;
	const toOriginalUrl = (text: string): string =>
		withoutCredentials(localOrigin && origin !== undefined ? text.replaceAll(localOrigin, origin) : text);
	const recorder = new Recorder({
		folder,
		settings: {
			tool: `${TOOL_NAME} ${TOOL_VERSION}`,
			label,
			...(url !== undefined && { url: withoutCredentials(url) }),
			options: { virtualClock, values, varyLatency },
		},
		instrumenter,
		sourceMaps,
		toOriginalUrl,
		focus,
	});
	try {
		const proxy = await startProxy({
			...(origin !== undefined && { target: origin }),
			...(port !== undefined && { port }),
			...(exclude && { exclude: (scriptUrl) => exclude(toOriginalUrl(scriptUrl)) }),
			varyLatency,
			...(hasPassword && {
				credentials: { username: TOOL_NAME, password: randomBytes(16).toString('hex') },
			}),
			instrumenter: recorder.instrumenter,
			sink: recorder,
			runtime: { code: runtimeCode, virtualClock, values, ...(focus && { focus }) },
		});
		localOrigin = new RegExp(String.raw`http://(?:localhost|127\.0\.0\.1|\[::1\]):${proxy.port}(?!\d)`, 'g');
		return { recorder, proxy };
	} catch (error) {
		recorder.discard();
		if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
		throw new Error(`Another program already uses port ${port}`, { cause: error });
	}
}

interface FinishedRecording {
	folder: string;
	/** Set when the scenario failed. */
	scenarioError: string | undefined;
	/** They can say why it failed. */
	warnings: readonly string[];
}

/** Makes one recording in the next numbered folder of `out`. */
async function recordOnce(
	tools: RecordingTools,
	options: RecordingOptions,
	{ url, label, out }: { url: string; label: string; out: string },
): Promise<FinishedRecording> {
	options.signal?.throwIfAborted();
	let recorder!: Recorder;
	const folder = await inNumberedFolder(out, async (folder) => {
		recorder = await recordInBrowser(tools, options, { url, label, folder });
	});
	return { folder, scenarioError: recorder.scenarioError, warnings: recorder.warnings };
}

/** Returns the recorder after it has saved everything. */
async function recordInBrowser(
	tools: RecordingTools,
	options: RecordingOptions,
	{ url, label, folder, hasPauses = false }: { url: string; label: string; folder: string; hasPauses?: boolean },
): Promise<Recorder> {
	const { browser: browserName = 'chromium', scenario, signal } = options;
	const address = parseAddress(url);
	// WebKit on macOS never uses a proxy for these addresses.
	const isReverse = browserName === 'webkit' && isLoopback(hostWithoutBrackets(address));
	const target = isReverse ? { target: address.origin } : {};
	const { recorder, proxy } = await startRecording(tools, options, {
		url,
		label,
		folder,
		hasPassword: true,
		...target,
	});
	try {
		if (isReverse) {
			recorder.warn(
				`${browserName} doesn't use a proxy for ${address.host}, so it opened the proxy's address instead.`,
			);
			address.protocol = 'http:';
			address.host = `localhost:${proxy.port}`;
		}
		const browser = await startBrowser({ name: browserName, ...(!isReverse && { proxy }) });
		const canceled = Promise.withResolvers<never>();
		const cancel = (): void => canceled.reject(signal?.reason);
		signal?.addEventListener('abort', cancel);
		try {
			signal?.throwIfAborted();
			recorder.browser = browser.description;
			await Promise.race([
				useApplication(address.href, { browser, proxy, recorder, scenario, hasPauses }),
				// Without these, a recording could end early and look like a complete one.
				browser.failure,
				canceled.promise,
			]);
		} finally {
			signal?.removeEventListener('abort', cancel);
			await browser.close();
		}
	} catch (error) {
		recorder.discard();
		throw error;
	} finally {
		await proxy.close();
	}
	await recorder.save();
	return recorder;
}

interface ApplicationUse {
	browser: RunningBrowser;
	proxy: ProxyHandle;
	recorder: Recorder;
	scenario: Scenario | undefined;
	/** Whether the user waits before each step. */
	hasPauses: boolean;
}

/** How long a user waits at most, for an application that is never quiet. */
const MAX_PAUSE = 1000;

/** Opens the application, uses it, and waits for the last events. */
async function useApplication(
	url: string,
	{ browser, proxy, recorder, scenario, hasPauses }: ApplicationUse,
): Promise<void> {
	const quiet = new QuietDetector(proxy.network, () => recorder.idleTime);
	const waitUntilQuiet = async (): Promise<void> => {
		if (await quiet.wait()) return;
		recorder.warn('The application was still busy after 10 seconds, so the recording ends in the middle of something.');
	};
	const page = await browser.context.newPage();
	await openPage(page, url, proxy);
	await waitUntilQuiet();
	if (scenario) {
		try {
			await (hasPauses ? withPauses(scenario, () => quiet.wait(MAX_PAUSE)) : scenario)(page);
		} catch (error) {
			// What the application did until then can show why.
			recorder.scenarioError = describeScenarioError(error);
		}
		await waitUntilQuiet();
	}
	await recorder.stop();
}

async function openPage(page: Page, url: string, proxy: ProxyHandle): Promise<void> {
	// Streamed documents can take long, and the application already runs while they load.
	const response = await page.goto(url, { waitUntil: 'commit' });
	if (!proxy.sawDocument()) {
		throw new Error(
			`The browser opened ${withoutCredentials(url)} without the proxy, so it can't be recorded. ` +
				'Check whether a system setting or a policy makes the browser ignore its proxy.',
		);
	}
	if (!response || response.ok()) return;
	const failure = proxy.loadFailure(response.url());
	if (failure !== undefined) throw new Error(`The tracing proxy can't load ${response.url()}. ${failure}`);
}

function parseAddress(url: string): URL {
	const address = URL.parse(url);
	if (address && /^https?:$/.test(address.protocol)) return address;
	throw new Error(`${JSON.stringify(url)} isn't an address that starts with http:// or https://`);
}

function labelsOf({ a, b, labels }: RecordBothOptions): { a: string; b: string } {
	return { a: labels?.a ?? labelOf(a), b: labels?.b ?? labelOf(b) };
}

/** Fails for a wrong address, before anything is recorded. */
function labelOf(url: string): string {
	parseAddress(url);
	return defaultLabel(url);
}

/** Addresses can have a name and a password in them, which nobody should find in a recording or on a screen. */
function withoutCredentials(text: string): string {
	return text.replaceAll(/(?<=https?:\/\/)[^\s/?#@]*@/gi, '');
}

const DEFAULT_ROOT = 'recordings';

/** Where recordings go when the user doesn't say it. */
export function defaultFolder(name: string): string {
	const fileName = name.replaceAll(/[^\w.-]+/g, '-').replaceAll(/^\.+|-+$/g, '');
	return path.join(DEFAULT_ROOT, fileName || 'recording');
}
