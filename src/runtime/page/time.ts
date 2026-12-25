import type { Agent, Realm } from './agent.ts';
import { replaceConstructor, replaceGetter, replaceMethod } from './patching.ts';
import { apply, construct, floor, methodOf, weakMapGet, weakMapSet, type Constructor } from './intrinsics.ts';

/** Shows the virtual clock to the application. */
export function installTime(agent: Agent, realm: Realm): void {
	const { originals, clock } = agent;
	if (!clock) return;
	const { global } = realm;

	const read = (): number => {
		// Reading the clock on an empty stack doesn't happen in traced code, but it must not stop the clock forever.
		if (agent.stack.isIdle()) agent.startRoot('microtask');
		return clock.read();
	};
	const today = (): number => agent.timeOrigin + floor(read());
	const timeOrigin = (): number => agent.timeOrigin + realm.clockOffset;

	replaceMethod(originals, global.Performance.prototype, 'now', (native) => ({
		now(this: unknown) {
			// The native method checks `this`.
			apply(native, this, []);
			return read() - realm.clockOffset;
		},
	}));
	replaceGetter(originals, global.Performance.prototype, 'timeOrigin', (native) => ({
		timeOrigin(this: unknown) {
			apply(native, this, []);
			return timeOrigin();
		},
	}));
	replaceMethod(originals, global.Performance.prototype, 'toJSON', (native) => ({
		toJSON(this: unknown) {
			const json: { timeOrigin: number } = apply(native, this, []);
			json.timeOrigin = timeOrigin();
			return json;
		},
	}));

	const toDateString = methodOf(global.Date.prototype, 'toString');
	replaceMethod(originals, global.Date, 'now', () => ({ now: today }));
	replaceConstructor(originals, global, 'Date', {
		construct(native: Constructor, args: unknown[], newTarget: Constructor) {
			return construct(native, args.length === 0 ? [today()] : args, newTarget);
		},
		apply: (native: Constructor) => toDateString(new native(today())),
	});
	installTemporal();
	installIdleTime();

	function installTemporal(): void {
		const { Temporal } = global;
		if (!Temporal) return;
		const { Now, Instant, ZonedDateTime } = Temporal;
		const { fromEpochMilliseconds } = Instant;
		const { timeZoneId } = Now;
		const toZonedDateTime = methodOf<any, string>(Instant.prototype, 'toZonedDateTimeISO');
		const instant = (): unknown => fromEpochMilliseconds(today());
		const zonedDateTime = (timeZone: unknown = timeZoneId()): unknown => toZonedDateTime(instant(), timeZone);

		replaceMethod(originals, Now, 'instant', () => ({ instant: () => instant() }));
		replaceMethod(originals, Now, 'zonedDateTimeISO', () => ({ now: (timeZone: unknown) => zonedDateTime(timeZone) }));
		for (const type of ['PlainDateTime', 'PlainDate', 'PlainTime']) {
			const convert = methodOf<any, string>(ZonedDateTime.prototype, `to${type}`);
			const name = `p${type.slice(1)}ISO`;
			replaceMethod(originals, Now, name, () => ({ now: (timeZone: unknown) => convert(zonedDateTime(timeZone)) }));
		}
	}

	/** Without this, the number of steps that an application takes in an idle callback depends on the real time. */
	function installIdleTime(): void {
		const ends = new WeakMap<object, number>();
		replaceMethod(originals, global.IdleDeadline?.prototype, 'timeRemaining', (native) => ({
			timeRemaining(this: object) {
				const remaining: number = apply(native, this, []);
				const now = read();
				const end = weakMapGet(ends, this);
				if (end === undefined) weakMapSet(ends, this, now + remaining);
				return end === undefined ? remaining : end > now ? end - now : 0;
			},
		}));
	}
}
