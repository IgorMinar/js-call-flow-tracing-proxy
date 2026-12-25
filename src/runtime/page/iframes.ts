import type { Agent, Realm, RealmGlobal } from './agent.ts';
import { getterOf, replaceGetter, replaceMethod } from './patching.ts';
import { apply } from './intrinsics.ts';
import { prepareWindow } from './windows.ts';

/** Prepares the windows of iframes that the application creates, and the empty windows that it opens. */
export function installIframes(agent: Agent, realm: Realm): void {
	const { originals } = agent;
	const { global } = realm;
	for (const name of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
		const prototype: object | undefined = global[name]?.prototype;
		const contentWindowOf = getterOf(prototype, 'contentWindow');
		if (!contentWindowOf) continue;

		replaceGetter(originals, prototype, 'contentWindow', (native) => ({
			contentWindow(this: unknown) {
				const window: RealmGlobal | null = apply(native, this, []);
				if (window) prepareWindow(agent, realm, window);
				return window;
			},
		}));

		replaceGetter(originals, prototype, 'contentDocument', (native) => ({
			contentDocument(this: unknown) {
				const document: unknown = apply(native, this, []);
				if (document) prepareWindow(agent, realm, contentWindowOf(this));
				return document;
			},
		}));
	}

	replaceMethod(originals, global.document && global, 'open', (native) => ({
		open(this: unknown, ...args: unknown[]) {
			const window: RealmGlobal | null = apply(native, this, args);
			// Any other page goes through the proxy.
			const isEmpty = args[0] === undefined || args[0] === '' || args[0] === 'about:blank';
			if (window && isEmpty) prepareWindow(agent, realm, window);
			return window;
		},
	}));
}
