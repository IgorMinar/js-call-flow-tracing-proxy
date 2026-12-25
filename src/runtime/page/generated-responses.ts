import type { Agent, Realm } from './agent.ts';
import { apply, isObject, methodOf } from './intrinsics.ts';
import { getterOf, replaceMethod } from './patching.ts';

/** What a browser runs or shows, as `Request.destination` calls it. */
const CODE_DESTINATIONS = /^(?:document|iframe|frame|script|worker|sharedworker)$/;

/**
 * Warns when a service worker answers a request for code with a response that it created itself, for example with a page
 * for people who are offline. The proxy only sees what comes from the network.
 */
export function installGeneratedResponses({ originals, connection, log }: Agent, { global }: Realm): void {
	const requestOf = getterOf(global.FetchEvent?.prototype, 'request');
	if (!requestOf) return;
	const destinationOf = getterOf(global.Request.prototype, 'destination')!;
	const requestUrlOf = getterOf(global.Request.prototype, 'url')!;
	const typeOf = getterOf(global.Response.prototype, 'type')!;
	const responseUrlOf = getterOf(global.Response.prototype, 'url')!;
	const then = methodOf(global.Promise.prototype, 'then');

	function check(event: unknown, response: unknown): void {
		try {
			const request = requestOf!(event);
			if (!log.quietly(() => CODE_DESTINATIONS.test(destinationOf(request)))) return;
			// Responses from the network and from a cache have a URL, or another type.
			if (typeOf(response) !== 'default' || responseUrlOf(response) !== '') return;
			const message = `The service worker created ${requestUrlOf(request)} itself. If that isn't a copy of something that it loaded, its code isn't recorded.`;
			connection.sendMessage({ type: 'warning', message });
		} catch {
			// It isn't a response.
		}
	}

	replaceMethod(originals, global.FetchEvent.prototype, 'respondWith', (native) => ({
		respondWith(this: unknown, ...args: unknown[]) {
			const result: unknown = apply(native, this, args);
			const response = args[0];
			if (!isObject(response)) return result;
			try {
				// Throws if it isn't a promise.
				void then(
					response as Promise<unknown>,
					(value) => check(this, value),
					() => {},
				);
			} catch {
				check(this, response);
			}
			return result;
		},
	}));
}
