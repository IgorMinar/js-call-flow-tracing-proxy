import { expect, it } from 'vitest';
import { append } from './intrinsics.ts';

it('append() works when the application added a setter for an index', () => {
	const list: string[] = [];
	let calls = 0;
	const set = (): void => {
		calls++;
	};
	Object.defineProperty(Array.prototype, 1, { set, configurable: true });
	try {
		append(list, 'a');
		append(list, 'b');
		append(list, 'c');
	} finally {
		Reflect.deleteProperty(Array.prototype, 1);
	}
	expect(list).toEqual(['a', 'b', 'c']);
	expect(calls).toBe(0);
});
