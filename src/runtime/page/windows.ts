import type { Agent, Realm, RealmGlobal } from './agent.ts';
import { runInlineScript } from './inline-script.ts';
import { findInstallation, installRealm } from './realm.ts';
import { createTrust } from './trusted-types.ts';

/**
 * Prepares a window that the application got hold of. It's usable before the browser requests anything for it, so the
 * proxy can't do it. When it loads a page of the same origin, that page gets the same window object.
 *
 * @param realm The realm that the window was created from.
 * @returns Whether the window has the runtime now. It can't have it when it has another origin.
 */
export function prepareWindow(agent: Agent, { nonce }: Realm, window: RealmGlobal): boolean {
	try {
		// This throws if the window has another origin.
		if (findInstallation(window)) return true;
	} catch {
		return false;
	}
	agent.log.quietly(() => {
		try {
			// The runtime should run in the window itself, so that its functions belong to that realm.
			runInlineScript(window, agent.runtimeSource, createTrust(window, agent.policies), nonce);
		} catch {
			// A policy forbids it.
		}
		if (!findInstallation(window)) installRealm(agent, window);
	});
	return true;
}

/**
 * Prepares the window that shows the document of a node.
 *
 * @returns Whether scripts in the document run, and have the runtime.
 */
export function prepareDocument(agent: Agent, realm: Realm, node: unknown): boolean {
	const { dom } = agent;
	// The owner of a document is null.
	const window = dom?.windowOf(dom.ownerDocument(node) ?? node);
	return !!window && prepareWindow(agent, realm, window);
}

/**
 * Prepares the windows of the empty iframes in nodes that were just added to a document. A script can also get them
 * without the iframe, for example as `window[0]`. Pages that an iframe loads come with the runtime.
 */
export function prepareEmptyFrames(agent: Agent, realm: Realm, frames: ArrayLike<Element>): void {
	const dom = agent.dom!;
	for (let i = 0; i < frames.length; i++) {
		const frame = frames[i]!;
		const url = dom.getAttribute(frame, 'src');
		if (dom.getAttribute(frame, 'srcdoc') !== null || (url && url !== 'about:blank')) continue;
		const window = dom.isConnected(frame) && dom.contentWindowOf(frame);
		if (window) prepareWindow(agent, realm, window);
	}
}
