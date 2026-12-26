import type { Frame, Page } from 'playwright-core';
import type { Scenario } from './scenario.ts';

/** What moves the mouse to an element before anything else. Applications can start to load something then. */
const WITH_MOUSE = ['click', 'dblclick', 'check', 'uncheck', 'setChecked'] as const;
const OTHERS = ['fill', 'press', 'type', 'tap', 'selectOption', 'setInputFiles', 'dragAndDrop'] as const;

type Action = (...args: unknown[]) => Promise<unknown>;

/**
 * The same scenario, but of a user who waits before each step, and between moving the mouse to a button and clicking it.
 * Playwright does everything at once, so what an application starts on `mouseover` races with the click. That can end in
 * another way in each version, although both do the same.
 *
 * @param pause Waits, for example until the application is quiet.
 */
export function withPauses(scenario: Scenario, pause: () => Promise<unknown>): Scenario {
	return async (page) => {
		const slowDown = (frame: Frame): void => addPauses(frame, pause);
		page.frames().forEach(slowDown);
		page.on('frameattached', slowDown);
		try {
			await scenario(page);
		} finally {
			page.off('frameattached', slowDown);
		}
	};
}

/** All locators and the page itself use the methods of the frame. They're only replaced in this one object. */
function addPauses(frame: Frame, pause: () => Promise<unknown>): void {
	const methods = frame as unknown as Record<string, Action>;
	const replace = (name: string, create: (original: Action) => Action): void => {
		methods[name] = create(methods[name]!.bind(frame));
	};
	const hover = methods['hover']!.bind(frame);
	for (const name of OTHERS) {
		replace(name, (original) => async (...args) => {
			await pause();
			return original(...args);
		});
	}
	for (const name of WITH_MOUSE) {
		replace(name, (original) => async (...args) => {
			await pause();
			const options = (name === 'setChecked' ? args[2] : args[1]) as Parameters<Page['hover']>[1];
			const { force, modifiers, position, strict, timeout } = options ?? {};
			// If that fails, so does the action itself, and its error says more.
			await hover(args[0], { force, modifiers, position, strict, timeout }).catch(() => {});
			await pause();
			return original(...args);
		});
	}
}
