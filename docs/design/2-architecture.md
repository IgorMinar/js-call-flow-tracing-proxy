# Architecture

How the parts of the [chosen design](./1-alternatives.md) fit together. The types in [`src/trace/types.ts`](../../src/trace/types.ts), [`src/diff/types.ts`](../../src/diff/types.ts), [`src/proxy/types.ts`](../../src/proxy/types.ts) and the protocol in [`src/runtime/protocol.ts`](../../src/runtime/protocol.ts) are the contracts between them.

```
 application ──> proxy ──> browser ──events──> recorder ──> recording folder
                  │ uses      │ runs                           │ several per mode
             instrumenter   runtime                          diff ──> report
```

| Folder           | What it does                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `src/instrument` | Turns source code into the same code plus trace calls, and describes its functions. Runs in Node and in the page. |
| `src/runtime`    | The code in the page: receives the trace calls, records what scheduled each callback, and sends events.           |
| `src/proxy`      | The HTTPS proxy: certificates, policies, HTML, and deciding what to instrument.                                   |
| `src/record`     | Starts the proxy and a browser, runs a scenario, and writes recordings.                                           |
| `src/trace`      | Reads and writes recordings, and builds the execution tree and the causal tree.                                   |
| `src/diff`       | Matches functions, compares causal trees, removes noise and ranks findings.                                       |
| `src/report`     | Renders a comparison as text, JSON or HTML.                                                                       |
| `src/cli.ts`     | The command line.                                                                                                 |

## Instrumentation

The instrumenter only inserts text. It never moves, changes or removes a character of the original, never adds a line break inside existing code, and its insertions can be removed again exactly. For a function body:

```js
function total(items) {
	const __ft = __ftE(42);
	try {
		return items.reduce(add, 0);
	} finally {
		__ftX(__ft);
	}
}
```

`__ftE()` returns the stack depth, and `__ftX()` goes back to it. So a frame that was left by an exception is cleaned up at the next exit.

| Hook                        | Inserted for                                                                    |
| --------------------------- | ------------------------------------------------------------------------------- |
| `__ftE(id)`, `__ftX(token)` | entry and exit of a synchronous function                                        |
| `__ftA(id)`, `__ftX(token)` | entry and exit of an async function or a generator. The token is an activation. |
| `__ftN(id)`                 | a function with an empty body                                                   |
| `__ftU(id)`, `__ftUA(id)`   | bodies that can't be wrapped in `try`. Used with `using`.                       |
| `__ftY(token, value)`       | before `await` or `yield`: the activation leaves the stack                      |
| `__ftR(token, value)`       | after `await` or `yield`: the activation returns to the stack                   |
| `__ftC(token)`              | start of a `catch` or `finally` block, and after `for await`: repairs the stack |
| `__ftW(token, iterable)`    | the iterable of `for await`                                                     |
| `__ftS(id)`, `__ftZ(id)`    | start and end of a classic script                                               |
| `__ftV(eval, code)`         | the argument of a direct `eval()`                                               |
| `__ftP(token, value)`       | only with the `values` option: notes the return value                           |

Function ids are numbers. The recorder gives each script a block of ids, starting at `baseId`. The block depends only on the script's text and kind, so the same script always gets the same instrumented code in a recording.

## Runtime

- One stack and one event buffer per agent. A same-origin iframe uses the state of its parent window, because they share an event loop. Each realm gets its own hooks.
- It wraps the browser's scheduling functions to learn which call registered a callback. If a wrapper is missing, the calls are still recorded, under a root of kind `unknown`. We can lose a cause, but never a call.
- The virtual clock stands still during a task, except that each reading moves it forward by 1/64 ms. That keeps code such as React's scheduler from taking a different path in each run.
- `Function.prototype.toString()` returns the original source.
- The runtime must not change the order of microtasks, and must not keep the application's objects alive.

## Comparing

1. Build the causal tree of each recording. A callback is a child of the call that registered it. Code after an `await` stays in its own function.
2. Match the functions of both modes by content: script hash and index first, then the text of the function, then its shape, then its neighbours. Never by URL or position.
3. Remove transparent functions, such as a framework that only one mode uses, and attach their children to the parent.
4. Fold loops, hash the subtrees, skip equal ones and align the rest.
5. Compare the recordings of the same mode with each other. What differs there is noise.
6. Report what differs in every pair of A and B and isn't noise, earliest first.

## Rules for every part

- A script that can't be instrumented runs unchanged, and the recording lists it. Nothing is dropped silently.
- Recordings hold function names, positions and call order. Argument and return values are only recorded with an explicit option, because they can contain personal data.
- The proxy listens on the loopback interface only, and creates a new certificate authority in memory for each run. It never touches the system's trust store.
