import { prependToScript } from '../../proxy/page-scripts.ts';
import { STOP_TIMEOUT, type Agent, type AgentConfig, type Realm } from './agent.ts';
import type { CodeUrlContent } from './code-urls.ts';
import { serialize } from './connection.ts';
import type { WorkerScript } from './dynamic-code.ts';
import { getterOf, replaceConstructor, replaceMethod, setterOf } from './patching.ts';
import {
	apply,
	construct,
	isObject,
	mapGet,
	mapSet,
	methodOf,
	startsWith,
	toDomString,
	toJson,
	toLowerCase,
	weakMapGet,
	weakMapSet,
	type Constructor,
} from './intrinsics.ts';
import { STOP_MESSAGE, STOPPED } from './worker-end.ts';

/** How long a worker's script has to stay available after `new Worker()` returned. */
const LOAD_TIMEOUT = 10_000;

/**
 * How long a worker may take to answer that it's going to stop, in ms. Without this tool, it would stop at once. So this
 * is only for the task that is running, and not for a worker that never returns to its event loop.
 */
const ANSWER_TIMEOUT = 250;

/** `untraced` workers have no runtime that could answer. */
type WorkerState = 'traced' | 'untraced' | 'terminated';

/**
 * Adds the runtime to workers that the application creates from a `blob:` or `data:` URL. The proxy never sees those
 * scripts. It takes care of all others.
 */
export function installWorkers(agent: Agent, realm: Realm): void {
	const { global } = realm;
	const states = new WeakMap<object, WorkerState>();

	for (const [name, kind] of [
		['Worker', 'worker'],
		['SharedWorker', 'sharedworker'],
	] as const) {
		if (!global[name]) continue;
		const prepareUrl = createUrlPreparation(agent, realm, kind);
		const replacement = replaceConstructor(agent.originals, global, name, {
			construct(native: Constructor, args: unknown[], newTarget: Constructor) {
				let state: WorkerState = 'traced';
				if (args.length > 0) {
					const url = toDomString(args[0]);
					if (startsWith(url, 'blob:') || startsWith(url, 'data:')) {
						const isModule = (args[1] as WorkerOptions | undefined)?.type === 'module';
						const preparedUrl = prepareUrl(url, isModule ? 'module' : 'script');
						if (preparedUrl === undefined) state = 'untraced';
						else args[0] = preparedUrl;
					}
				}
				const worker: object = construct(native, args, newTarget === replacement ? native : newTarget);
				weakMapSet(states, worker, state);
				if (kind === 'worker') ignoreEventsAfterEnd(worker as Worker);
				return worker;
			},
		});
	}
	if (!global.Worker) return;

	const { MessageChannel, setTimeout } = global;
	const stopImmediatePropagation = methodOf(global.Event.prototype, 'stopImmediatePropagation');
	const addListener = methodOf(global.EventTarget.prototype, 'addEventListener');
	const postMessage = methodOf(global.Worker.prototype, 'postMessage');
	const port1Of = getterOf(MessageChannel.prototype, 'port1')!;
	const port2Of = getterOf(MessageChannel.prototype, 'port2')!;
	const messageData: (event: MessageEvent) => unknown = getterOf(global.MessageEvent.prototype, 'data')!;
	const setOnMessage = setterOf(global.MessagePort.prototype, 'onmessage')!;

	/** A terminated worker still runs for a moment, but the application must not hear from it. */
	function ignoreEventsAfterEnd(worker: Worker): void {
		const ignore = (event: Event): void => {
			if (weakMapGet(states, worker) === 'terminated') stopImmediatePropagation(event);
		};
		// These are the first listeners, so they run before the application's.
		addListener(worker, 'message', ignore);
		addListener(worker, 'messageerror', ignore);
		addListener(worker, 'error', ignore);
	}

	replaceMethod(agent.originals, global.Worker.prototype, 'terminate', (native) => ({
		terminate(this: Worker) {
			const state = isObject(this) ? weakMapGet(states, this) : undefined;
			if (state === 'terminated') return;
			if (state !== 'traced') return apply(native, this, []);
			weakMapSet(states, this, 'terminated');
			const channel = new MessageChannel();
			const port = port1Of(channel);
			let isTerminated = false;
			let hasAnswered = false;
			const terminate = (): void => {
				isTerminated = true;
				apply(native, this, []);
			};
			setOnMessage(port, (event: MessageEvent) => {
				hasAnswered = true;
				if (messageData(event) === STOPPED) terminate();
			});
			postMessage(this, { __proto__: null, [STOP_MESSAGE]: port2Of(channel) }, { transfer: [port2Of(channel)] });
			const terminateLate = (): void => {
				if (isTerminated) return;
				terminate();
				// If there were events, the recorder notices on the worker's own connection that some are missing.
				const message = "A worker was terminated, but it didn't answer. Maybe it never started.";
				agent.connection.sendMessage({ type: 'warning', message });
			};
			setTimeout(() => {
				if (!hasAnswered) terminateLate();
			}, ANSWER_TIMEOUT);
			setTimeout(terminateLate, 2 * STOP_TIMEOUT);
		},
	}));
}

/**
 * Returns a function that puts the runtime in front of a worker's script, and returns the URL of the result. It returns
 * undefined if that isn't possible.
 */
function createUrlPreparation(
	agent: Agent,
	realm: Realm,
	kind: 'worker' | 'sharedworker',
): (url: string, scriptKind: 'script' | 'module') => string | undefined {
	const { config, runtimeSource, dynamicCode, connection, log } = agent;
	const { URL, setTimeout } = realm.global;
	const { trust } = realm;
	const revokeObjectUrl = methodOf(URL, 'revokeObjectURL');
	const read = createSyncReader(agent, realm);
	/** The browser recognizes a shared worker by its URL, so the same URL must lead to the same result. */
	const sharedUrls = new Map<string, string>();

	function createUrl(originalUrl: string, code: string, type = 'text/javascript'): string {
		const url = realm.codeUrls!.create(originalUrl, code, type);
		if (kind === 'worker') setTimeout(() => revokeObjectUrl(URL, url), LOAD_TIMEOUT);
		return url;
	}

	const runtimeWith = (script?: WorkerScript): string =>
		`globalThis.__ftConfig=${serializeConfig({ ...config, agent: kind, script })};${runtimeSource};`;

	function addRuntime(url: string, { text, type }: CodeUrlContent, scriptKind: 'script' | 'module'): string {
		const { code, script, hasImports } = dynamicCode.instrumentWorker(text, scriptKind);
		const runtime = runtimeWith(script);
		const prefix = hasImports ? `import ${toJson(createUrl(url, runtime))};` : runtime;
		return createUrl(url, prependToScript(prefix, code, scriptKind), type);
	}

	function prepare(url: string, scriptKind: 'script' | 'module'): string {
		const known = realm.codeUrls!.read(url);
		if (known === undefined && scriptKind === 'script') {
			// The worker itself can wait for the text. There, the runtime instruments it.
			return createUrl(url, `${runtimeWith()}importScripts(${toJson(realm.codeUrls!.copyScript(url))})`);
		}
		const content = known ?? read(url);
		return log.quietly(() => addRuntime(url, content, scriptKind));
	}

	return (url, scriptKind) => {
		const key = `${scriptKind} ${url}`;
		const sharedUrl = mapGet(sharedUrls, key);
		if (sharedUrl) return sharedUrl;
		try {
			const newUrl = trust.scriptUrl(prepare(url, scriptKind));
			if (kind === 'sharedworker') mapSet(sharedUrls, key, newUrl);
			return newUrl;
		} catch (error) {
			const message = `A worker isn't recorded, because its script can't be read: ${(error as Error).message}`;
			connection.sendMessage({ type: 'warning', message });
			return undefined;
		}
	};
}

/** Returns a function that asks the browser for the content of a URL, and waits for it. */
export function createSyncReader(agent: Agent, { global }: Realm): (url: string) => CodeUrlContent {
	const { XMLHttpRequest } = global;
	const open = methodOf(XMLHttpRequest.prototype, 'open');
	const send = methodOf(XMLHttpRequest.prototype, 'send');
	const responseHeaderOf = methodOf(XMLHttpRequest.prototype, 'getResponseHeader');
	const responseTextOf = getterOf(XMLHttpRequest.prototype, 'responseText')!;
	return (url) => {
		const request = new XMLHttpRequest();
		open(request, 'GET', url, false);
		agent.wait(() => send(request));
		return { text: responseTextOf(request), type: toLowerCase(responseHeaderOf(request, 'content-type') ?? '') };
	};
}

/** Like `serialize()`, for the only object that has another object in it. */
function serializeConfig({ script, ...config }: AgentConfig): string {
	const json = serialize(config);
	if (!script) return json;
	const { message, functionCount } = script;
	return `{...${json},script:{functionCount:${functionCount},message:${serialize(message)}}}`;
}
