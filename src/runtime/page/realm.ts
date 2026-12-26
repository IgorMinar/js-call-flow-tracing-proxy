import type { Agent, Realm, RealmGlobal } from './agent.ts';
import { installCallbacks } from './callbacks.ts';
import { installEventDispatch } from './event-dispatch.ts';
import { installCodeUrls, type CodeUrls } from './code-urls.ts';
import { installErrorReports } from './errors.ts';
import { installEval } from './eval.ts';
import { installFrameElements } from './frame-elements.ts';
import { installFunctionConstructors } from './function-constructors.ts';
import { installFunctionText } from './function-text.ts';
import { installImportScripts } from './import-scripts.ts';
import { createHandlerAttributes } from './handler-attributes.ts';
import { installGeneratedResponses } from './generated-responses.ts';
import { installHandlers } from './handlers.ts';
import { installHooks } from './hooks.ts';
import { installIframes } from './iframes.ts';
import { installListeners } from './listeners.ts';
import { installMarkupChanges } from './markup-changes.ts';
import { installObservers } from './observers.ts';
import { defineProperty } from './intrinsics.ts';
import { createOriginalMarkup } from './original-markup.ts';
import { installPromises } from './promises.ts';
import { installRandom } from './random.ts';
import { createScriptElements } from './script-elements.ts';
import { installSyncWaits } from './sync-waits.ts';
import { installTime } from './time.ts';
import { installTimers } from './timers.ts';
import { installViewTransitions } from './view-transitions.ts';
import { installWorkers } from './workers.ts';
import { installWorkerEnd } from './worker-end.ts';

/** What the runtime leaves in a realm, so that it isn't installed twice, and so that iframes find their agent. */
export interface Installation {
	readonly agent: Agent;
	readonly realm: Realm;
}

const MARKER = '__ftRealm';

/** @throws When the window has another origin. */
export function findInstallation(global: RealmGlobal): Installation | undefined {
	return global[MARKER];
}

/**
 * Defines the hooks of a realm, and wraps its built-in functions.
 *
 * @param hasHandlers See `AgentConfig`.
 */
export function installRealm(agent: Agent, global: RealmGlobal, hasHandlers = false): void {
	const kind = agent.config.agent !== 'window' ? 'worker' : global.parent === global ? 'window' : 'iframe';
	const realm = agent.addRealm(global, kind);
	const installation: Installation = { agent, realm };
	defineProperty(global, MARKER, { value: installation });

	installCallbacks(agent, realm);
	installHooks(agent, realm);
	installErrorReports(agent, realm);
	// The rest runs in the order in which it depends on each other: the last ones use what the others replace.
	installEval(agent, realm);
	installWorkers(agent, realm);
	installImportScripts(agent, realm);
	installWorkerEnd(agent, realm);
	installGeneratedResponses(agent, realm);
	const codeUrls = (realm.codeUrls = installCodeUrls(agent, realm));
	installIframes(agent, realm);
	installMarkup(agent, realm, codeUrls);
	installSyncWaits(agent, realm);
	installFunctionConstructors(agent, realm);
	installTimers(agent, realm);
	installObservers(agent, realm);
	installViewTransitions(agent, realm);
	const dispatch = installEventDispatch(agent, realm);
	agent.pastEvents.watch(global);
	installListeners(agent, realm, dispatch);
	installHandlers(agent, realm, dispatch);
	installTime(agent, realm);
	installRandom(agent, realm);
	installPromises(agent, realm);
	installFunctionText(agent, realm);
	realm.originalMarkup?.watch({ hasHandlers });
}

/** Takes care of the code that is part of a document. */
function installMarkup(agent: Agent, realm: Realm, codeUrls: CodeUrls): void {
	const { dom } = agent;
	if (!dom) return;
	const handlers = createHandlerAttributes(agent, realm, dom);
	const scripts = createScriptElements(agent, realm, { dom, codeUrls });
	const frames = installFrameElements(agent, realm, dom, codeUrls);
	installMarkupChanges(agent, realm, { dom, scripts, handlers, frames });
	realm.originalMarkup = createOriginalMarkup(agent, realm, { dom, scripts, handlers });
}
