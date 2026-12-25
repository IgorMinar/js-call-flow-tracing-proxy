import type { Agent, Realm } from './agent.ts';
import { findOwner, getterOf, replaceMethod } from './patching.ts';
import { apply, isObject, methodOf } from './intrinsics.ts';

/** Property of the message that asks a worker to end. Its value is the port for the answer. */
export const STOP_MESSAGE = '__ftStop';

/** The answers on that port: the worker is going to stop, and it has sent everything. */
const STOPPING = 'stopping';
export const STOPPED = 'stopped';

/** Makes sure that a worker sends its last events, whether it ends itself or the page ends it. */
export function installWorkerEnd(agent: Agent, realm: Realm): void {
	const { global } = realm;
	if (agent.config.agent !== 'worker' && agent.config.agent !== 'sharedworker') return;

	replaceMethod(agent.originals, findOwner(global, 'close'), 'close', (native) => ({
		close() {
			if (!agent.isStopped()) agent.stop(() => apply(native, global, []));
		},
	}));

	const dataOf = getterOf(global.MessageEvent.prototype, 'data')!;
	const stopImmediatePropagation = methodOf(global.Event.prototype, 'stopImmediatePropagation');
	const postMessage = methodOf(global.MessagePort.prototype, 'postMessage');
	// This is the first listener, so the application doesn't get the message.
	global.addEventListener('message', (event: Event) => {
		const data = dataOf(event);
		if (!isObject(data) || !(STOP_MESSAGE in data)) return;
		stopImmediatePropagation(event);
		const port = data[STOP_MESSAGE] as MessagePort;
		postMessage(port, STOPPING);
		agent.stop(() => postMessage(port, STOPPED));
	});
}
