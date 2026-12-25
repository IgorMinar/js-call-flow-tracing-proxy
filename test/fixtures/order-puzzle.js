// Everything whose order an instrumented application must keep: microtask ticks of promises, async functions and
// generators, listeners, observers and timers. The spec runs it with and without the runtime. It provides `log()` and
// `finish()`.
const L = log;
const P = (n, name) => {
	let p = Promise.resolve();
	for (let i = 0; i < n; i++) p = p.then(() => L(name + i));
	return p;
};
async function main() {
	// tick counting: each case races against a chain of plain promise reactions
	P(6, 'a');
	(async () => {
		L('r0');
		const v = await (async () => {
			return Promise.resolve('ret');
		})();
		L(v);
	})();
	await P(8, 'b');
	P(6, 'c');
	(async () => {
		await {
			then(r) {
				L('thenable');
				r();
			},
		};
		L('after thenable');
	})();
	await P(8, 'd');
	P(6, 'e');
	Promise.reject(1)
		.catch(() => {
			L('caught');
			throw 2;
		})
		.finally(() => L('fin'))
		.then(0, (e) => L('rej' + e));
	await P(8, 'f');
	P(9, 'g');
	async function* ag() {
		try {
			yield 1;
			const s = yield Promise.resolve(2);
			L('sent' + s);
			yield* [3, 4];
		} finally {
			await null;
			L('ag-finally');
		}
	}
	(async () => {
		for await (const v of ag()) {
			L('ag' + v);
			if (v === 3) break;
		}
		L('ag-done');
	})();
	await P(14, 'h');
	P(9, 'i');
	(async () => {
		for await (const v of [Promise.resolve('s1'), 's2']) L(v);
		L('sync-iter-done');
	})();
	await P(12, 'j');
	P(5, 'k');
	(async () => {
		try {
			await Promise.reject(new Error('x'));
		} catch (e) {
			L('catch ' + e.message);
		} finally {
			L('finally');
		}
	})();
	(async () => {
		try {
			throw 1;
		} catch {
			await 0;
			L('after catch await');
		}
	})();
	await P(6, 'l');
	P(5, 'm');
	Promise.all([1, Promise.resolve(2)]).then((v) => L('all' + v));
	Promise.race([P(1, 'race'), 5]).then((v) => L('race=' + v));
	Promise.any([Promise.reject(0), 7]).then((v) => L('any' + v));
	await P(8, 'n');
	// events
	const t = new EventTarget();
	const h1 = function (e) {
		L('h1 ' + (this === t) + ' ' + (e.currentTarget === t));
	};
	const obj = {
		handleEvent(e) {
			L('obj ' + (this === obj));
		},
	};
	t.addEventListener('x', h1);
	t.addEventListener('x', h1);
	t.addEventListener('x', h1, true);
	t.addEventListener('x', obj);
	t.addEventListener('x', () => L('once'), { once: true });
	t.addEventListener('x', () => {
		throw new Error('in listener');
	});
	t.addEventListener('x', (e) => {
		L('stop');
		e.stopImmediatePropagation();
	});
	t.addEventListener('x', () => L('never'));
	addEventListener('error', (e) => {
		L('onerror ' + e.message.replace(/^.*?(Error)/, '$1'));
		e.preventDefault();
	});
	t.dispatchEvent(new Event('x'));
	t.removeEventListener('x', h1);
	t.removeEventListener('x', obj);
	t.dispatchEvent(new Event('x'));
	const b = document.createElement('button');
	const oc = function () {
		L('onclick ' + (this === b));
	};
	b.onclick = oc;
	L('same ' + (b.onclick === oc));
	b.click();
	b.onclick = null;
	L('null ' + b.onclick);
	b.click();
	// misc identity and semantics
	L(Promise.prototype.then.name + Promise.prototype.then.length + ' ' + setTimeout.name + setTimeout.length);
	class Q extends Promise {}
	L('sub ' + (Q.resolve(1).then(() => {}) instanceof Q));
	L(
		(function () {
			return typeof this;
		})(),
	);
	const mo = new MutationObserver((r, o) => L('mo ' + r.length + (o === mo)));
	L('mo inst ' + (mo instanceof MutationObserver));
	mo.observe(b, { attributes: true });
	P(2, 'o');
	b.setAttribute('z', 1);
	b.setAttribute('z', 2);
	await P(4, 'p');
	setTimeout(
		function (a, c) {
			L('timer ' + a + c + (this === window));
		},
		0,
		1,
		2,
	);
	await new Promise((r) => setTimeout(r, 10));
	addEventListener('unhandledrejection', (e) => {
		L('unhandled ' + e.reason);
		e.preventDefault();
	});
	Promise.reject('u');
	await new Promise((r) => setTimeout(r, 10));
	function* g() {
		try {
			const x = yield 1;
			L('g' + x);
		} finally {
			L('g-fin');
		}
	}
	const it = g();
	it.next();
	it.return(5);
	const [d1] = g();
	L(d1);
	const f = function () {
		return arguments.length + new.target;
	};
	L(f(1, 2));
	finish();
}

main();
