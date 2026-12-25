'use strict';
function declaration(a, b = parameterDefault()) {
	hit('declaration');
	return a + b;
}
function parameterDefault() {
	hit('parameterDefault');
	return 1;
}
const arrowExpression = (x) => (hit('arrowExpression'), x * 2);
const arrowBlock = (x) => {
	hit('arrowBlock');
	return arrowExpression(x);
};
const functionExpression = function named(x) {
	hit('functionExpression');
	return arrowBlock(x) ?? null;
};
const object = {
	method() {
		hit('objectMethod');
		return this?.value;
	},
	get value() {
		hit('getter');
		return 5;
	},
	set value(newValue) {
		hit('setter');
		this.lastValue = newValue;
	},
	['comp' + 'uted']() {
		hit('computedMethod');
		return 1;
	},
	toJSON() {
		hit('toJSON');
		return { a: 1 };
	},
};

class Base {
	constructor() {
		hit('Base');
		this.b = 1;
	}
}
class Derived extends Base {
	#secret = 1;
	field = (() => {
		hit('fieldInitializer');
		return 1;
	})();
	static {
		(() => {
			hit('staticBlock');
		})();
	}
	constructor() {
		hit('Derived');
		super();
		this.#privateMethod();
	}
	#privateMethod() {
		hit('privateMethod');
		return this.#secret;
	}
	static create() {
		hit('staticMethod');
		return new Derived();
	}
	handler = () => {
		hit('fieldArrow');
		return this.b;
	};
}

function thrower() {
	hit('thrower');
	throw new Error('expected');
}
function catcher() {
	hit('catcher');
	try {
		thrower();
	} catch {
		return 1;
	} finally {
		arrowExpression(1);
	}
}
function* generator() {
	hit('generator');
	yield 1;
	arrowExpression(3);
	yield 2;
}
function recursive(n) {
	hit('recursive');
	return n ? recursive(n - 1) : 0;
}
function mapper(x) {
	hit('mapper');
	return x;
}
function comparator(a, b) {
	hit('comparator');
	return a - b;
}
function replacer(match) {
	hit('replacer');
	return match;
}

async function asyncFunction() {
	hit('asyncFunction');
	await null;
	arrowExpression(4);
	await undefined;
	return 1;
}
async function asyncCaller() {
	hit('asyncCaller');
	await asyncFunction();
	return 1;
}
async function* asyncGenerator() {
	hit('asyncGenerator');
	yield 1;
}
function thenCallback() {
	hit('thenCallback');
}
function microtaskCallback() {
	hit('microtaskCallback');
}
function timerCallback() {
	hit('timerCallback');
	Promise.resolve().then(thenCallback);
	queueMicrotask(microtaskCallback);
}
function frameCallback() {
	hit('frameCallback');
}
function mutationCallback() {
	hit('mutationCallback');
}
function clickListener() {
	hit('clickListener');
	arrowExpression(9);
}
class CustomElement extends HTMLElement {
	connectedCallback() {
		hit('connectedCallback');
	}
}
customElements.define('custom-element', CustomElement);

declaration(1);
functionExpression(2);
object.method();
object.value = 3;
object.computed();
JSON.stringify(object);
Derived.create().handler();
catcher();
[...generator()];
recursive(3);
[3, 1, 2].map(mapper).sort(comparator);
'aba'.replace(/a/g, replacer);
document.body.append(document.createElement('custom-element'));
eval(`function evaluated() { hit('evaluated'); } evaluated();`);
new Function(`hit('newFunction');`)();
setTimeout(`hit('stringTimer');`, 0);
