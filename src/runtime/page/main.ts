/**
 * The runtime's entry. `bundle.ts` puts everything into one function, `__ftRuntime()`, and calls it. It runs in every
 * realm before the application, and once more when an iframe loads a page.
 */
import { createAgent, type Agent, type AgentConfig, type RealmGlobal } from './agent.ts';
import { findInstallation, installRealm } from './realm.ts';

/** The function that this code runs in. */
declare const __ftRuntime: () => void;

function findParentAgent(global: RealmGlobal): Agent | undefined {
	for (let window = global; window.parent && window.parent !== window;) {
		window = window.parent;
		try {
			const installation = findInstallation(window);
			if (installation) return installation.agent;
		} catch {
			// It has another origin. The window around it can still have the same one.
		}
	}
	return undefined;
}

function install(global: RealmGlobal): void {
	const installation = findInstallation(global);
	const config: AgentConfig | undefined = global.__ftConfig;
	delete global.__ftConfig;
	const hasHandlers = config?.hasHandlers;
	if (installation) {
		installation.agent.updateRealm(installation.realm);
		return installation.realm.originalMarkup?.watch({ hasHandlers: !!hasHandlers });
	}

	const agent = findParentAgent(global);
	if (agent) return installRealm(agent, global, hasHandlers);
	if (!config) throw new Error('The runtime has no configuration');
	installRealm(
		createAgent(global, config, `(${Function.prototype.toString.call(__ftRuntime)})()`),
		global,
		hasHandlers,
	);
}

install(globalThis as RealmGlobal);
