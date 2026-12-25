import type { Agent, Realm } from './agent.ts';
import { isCodeUrl } from './code-urls.ts';
import { findOwner, replaceMethod } from './patching.ts';
import { apply, toDomString } from './intrinsics.ts';
import { createSyncReader } from './workers.ts';

/** Instruments the scripts that a worker imports from `blob:` and `data:` URLs. The proxy takes care of all others. */
export function installImportScripts(agent: Agent, realm: Realm): void {
	const { global, trust } = realm;
	// A service worker has no synchronous requests.
	if (!global.importScripts || !global.XMLHttpRequest) return;
	const read = createSyncReader(agent, realm);

	function instrument(url: string): string {
		try {
			const { text, type } = realm.codeUrls!.read(url) ?? read(url);
			const code = agent.dynamicCode.instrument(text, 'script');
			// Some browsers refuse other types.
			return trust.scriptUrl(realm.codeUrls!.create(url, code, type));
		} catch (error) {
			const message = `A script of a worker isn't recorded, because it can't be read: ${(error as Error).message}`;
			agent.connection.sendMessage({ type: 'warning', message });
			return url;
		}
	}

	replaceMethod(agent.originals, findOwner(global, 'importScripts'), 'importScripts', (native) => ({
		importScripts(this: unknown, ...args: unknown[]) {
			for (let i = 0; i < args.length; i++) {
				const url = toDomString(args[i]);
				if (isCodeUrl(url)) args[i] = instrument(url);
			}
			return apply(native, this, args);
		},
	}));
}
