import type { Agent, Realm } from './agent.ts';
import { wrapCallback } from './callbacks.ts';
import type { Dispatch } from './event-dispatch.ts';
import type { HandlerAccessors } from './event-registry.ts';
import { disguise } from './patching.ts';
import {
	apply,
	defineProperty,
	getOwnPropertyDescriptor,
	isCallable,
	isObject,
	mapDelete,
	mapGet,
	mapSet,
	weakMapGet,
	weakMapSet,
	type Callable,
} from './intrinsics.ts';
import type { TurnSource } from './stack.ts';

/** Wraps all properties such as `onclick`, on every kind of object that has them. */
export function installHandlers(agent: Agent, realm: Realm, dispatch: Dispatch): void {
	for (const owner of ownersOfHandlers(realm.global)) {
		const accessors: Record<string, HandlerAccessors> = { __proto__: null } as never;
		for (const name of Object.getOwnPropertyNames(owner)) {
			const descriptor = name.startsWith('on') && getOwnPropertyDescriptor(owner, name);
			if (!descriptor || !descriptor.get || !descriptor.set) continue;
			accessors[name] = descriptor as HandlerAccessors;
			if (descriptor.configurable) replaceHandler(agent, realm, dispatch, { owner, name, descriptor });
		}
		weakMapSet(agent.eventRegistry.handlerAccessors, owner, accessors);
	}
}

/** The global object, and the prototypes of everything that the browser defines. */
function ownersOfHandlers(global: object): Set<object> {
	const owners = new Set([global]);
	for (const name of Object.getOwnPropertyNames(global)) {
		if (!/^[A-Z]/.test(name)) continue;
		// Only look at values, because some getters have side effects.
		const value: unknown = getOwnPropertyDescriptor(global, name)?.value;
		if (isCallable(value) && isObject(value.prototype)) owners.add(value.prototype);
	}
	return owners;
}

interface HandlerProperty {
	owner: object;
	name: string;
	descriptor: PropertyDescriptor;
}

function replaceHandler(
	agent: Agent,
	realm: Realm,
	dispatch: Dispatch,
	{ owner, name, descriptor }: HandlerProperty,
): void {
	const { get: nativeGet, set: nativeSet } = descriptor as { get: Callable; set: Callable };
	const { originals, stack, log, eventRegistry, pastEvents } = agent;
	const { handlers, handlerRegistrations } = eventRegistry;
	const type = name.slice(2);

	/** Remembers the registration of a handler, and cancels the one that it replaces. */
	function replaceRegistration(target: object, reg: number): void {
		let registrations = weakMapGet(handlerRegistrations, target);
		if (!registrations) weakMapSet(handlerRegistrations, target, (registrations = new Map()));
		stack.cancel(mapGet(registrations, type) ?? 0);
		if (reg === 0) mapDelete(registrations, type);
		else mapSet(registrations, type, reg);
	}

	const accessor: { get: Callable; set: Callable } = {
		get(this: unknown) {
			const handler: unknown = apply(nativeGet, this, []);
			return isObject(handler) ? (weakMapGet(handlers, handler) ?? handler) : handler;
		},
		set(this: unknown, value: unknown) {
			const target = this ?? realm.global;
			if (!isCallable(value)) {
				apply(nativeSet, this, [value]);
				if (isObject(target)) replaceRegistration(target, 0);
				return;
			}
			const source: TurnSource = { kind: 0, reg: 0, realm: realm.id, phase: 'task' };
			const handler = wrapCallback(agent, value, (self, args) => dispatch(source, value, self, args));
			weakMapSet(handlers, handler, value);
			apply(nativeSet, this, [handler]);
			const kind = log.stringId(`on:${type}`);
			source.reg = stack.register(kind);
			if (pastEvents.has(target as object, type)) stack.markLate(source.reg);
			source.kind = source.reg === 0 ? log.stringId(`event:${type}`) : kind;
			replaceRegistration(target as object, source.reg);
		},
	};
	defineProperty(owner, name, {
		...descriptor,
		get: disguise(originals, accessor.get, nativeGet),
		set: disguise(originals, accessor.set, nativeSet),
	});
}
