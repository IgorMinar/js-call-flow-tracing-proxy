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
| `src/cli`        | The command line, which `src/cli.ts` starts.                                                                      |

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
| `__ftE(id, null, event)`    | the same for the handler in an attribute such as `onclick`, also with `__ftU()` |
| `__ftA(id)`, `__ftX(token)` | entry and exit of an async function or a generator. The token is an activation. |
| `__ftN(id)`                 | a function with an empty body                                                   |
| `__ftU(id)`, `__ftUA(id)`   | bodies that can't be wrapped in `try`. Used with `using`.                       |
| `__ftY(token, value)`       | before `await` or `yield`: the activation leaves the stack                      |
| `__ftR(token, value)`       | after `await` or `yield`: the activation returns to the stack                   |
| `__ftK(token, error)`       | start of a `catch` block: repairs the stack, and records the exception          |
| `__ftC(token)`              | start of a `finally` block, and after loops that wait: repairs the stack        |
| `__ftW(token, iterable)`    | the iterable of `for await`: the activation is back before the loop goes on     |
| `__ftD(token, iterable)`    | the iterable of `yield*`: the activation is back while its iterator runs        |
| `__ftO(token, iterable)`    | an iterable that the function iterates over while it can wait in between        |
| `__ftUC(token)`             | end of a block with `using`: does the same as `__ftC`. Used with `using`.       |
| `__ftUY(token)`             | end of a block with `await using`: does the same as `__ftY`. Used with `using`. |
| `__ftS(id)`, `__ftZ(id)`    | start and end of a classic script                                               |
| `__ftV(eval, code)`         | the argument of a direct call of `eval`                                         |
| `__ftQ(0, eval)`            | `eval` where its value is read, as in `const run = eval`                        |
| `__ftG(0, object)`          | the object that `eval` is read from, as in `window.eval(code)`                  |
| `__ftI(0, url)`             | the URL in `import(url)`                                                        |
| `__ftP(token, value)`       | only with the `values` option: notes the return value                           |
| `__ftT(probe, value)`       | only with the `focus` option: notes the value of an expression                  |
| `__ftTC(token)`             | only with the `focus` option: starts to count the steps of loops for a new call |

Function ids are numbers. The recorder gives each script a block of ids, starting at `baseId`. The block depends only on the script's text and kind, so the same script always gets the same instrumented code in a recording.

## Runtime

- One stack and one event buffer per agent. A same-origin iframe uses the state of its parent window, because they share an event loop. Each realm gets its own hooks.
- It wraps the browser's scheduling functions to learn which call registered a callback. If a wrapper is missing, the calls are still recorded, under a root of kind `unknown`. We can lose a cause, but never a call.
- The virtual clock stands still during a task, except that each reading moves it forward by about a microsecond. That keeps code such as React's scheduler from taking a different path in each run. A page and its iframes of the same origin share one clock, and a timer never shows its callback less time than its delay.
- `Function.prototype.toString()` returns the original source, and so do the DOM's ways to read markup, scripts and attributes. Elements that the proxy changed have the attribute `__ft`, which says what to give back. The runtime removes it before the application can see it, and mutation observers don't get the records of its changes.
- Code that never goes through the network is instrumented in the page: `eval()`, `new Function()`, inserted scripts and markup, event handler attributes, `srcdoc`, and `blob:` and `data:` URLs. That's why the runtime contains the instrumenter. A changed `srcdoc` has the original in a comment, so that the application still gets to see that one, also in a copy.
- It remembers for each window, document and emulated document whether `load`, `DOMContentLoaded` and `pageshow` have happened, and marks a listener that is added afterwards. The mark costs nothing per call, and isn't compared. It only explains a listener that never ran.
- It reports errors that the application doesn't catch. They can be the only sign that something is wrong.
- A service worker's own responses never reach the proxy, so the runtime warns about them.
- The runtime must not change the order of microtasks, and must not keep the application's objects alive.

## Proxy

- **Policies.** It adds what the runtime needs to a Content Security Policy, and nothing else. A script that the policy would block stays blocked, except those that an `Integrity-Policy` blocks, with a warning.
- **Integrity.** Browsers can't check an instrumented script. So the proxy removes `integrity` and compares the original script itself. If a script gets its `integrity` in the page, the runtime tells the proxy about it first.
- **What the application fetches stays as it is.** Only what the browser runs is instrumented, according to `Sec-Fetch-Dest`. The header `Vary` and the entity tags keep the two apart in the browser's cache. The exception is a response that a service worker passes on to a page.
- **Access.** `record` and `compare` create a random password for each run, which only their own browser knows. The `proxy` command can't do that, because Chrome has no option for it. In reverse mode, the proxy only answers requests for its own address, so that other websites can't reach it by DNS rebinding.

## Recordings

- Only the user who created a recording can read it, and Git ignores the default folder, `recordings`.
- A scenario that fails doesn't delete anything: the recording is kept, says what went wrong, and `record` returns the exit code 2.
- The recorder loads source maps directly from the servers. The source map of a public website can't be at a local address, not even after a redirect. Otherwise, a website could make this tool read something from the local network.
- Recordings can come from someone else, so `src/trace/validation.ts` checks every file, and reports escape control characters.

## Comparing

1. Build the causal tree of each recording. A callback is a child of the call that registered it. Code after an `await` stays in its own function, and the tree says which calls come after an `await`. A listener that runs while the application is in a call, for example because of `element.click()`, is a child of that call. If it runs on its own in the other mode, the two differences are joined to one finding.
2. Match the functions of both modes by content: script hash and index first, then the text of the function, then its shape. What is left was changed, and is matched by its name or its place among its siblings, if the rest of the script matches. Never by URL or position. A script without functions, such as the inline script with data that a server writes for each request, is matched by its code without the data. Only the top levels of scripts that have nothing in common are matched by their address.
3. Remove transparent functions, such as a framework that only one mode uses, and attach their children to the parent. The helpers and module wrappers of bundlers are always transparent, because they aren't the application's code.
4. Choose the most typical recording of each mode. Fold loops, hash the subtrees, skip equal ones and align the rest. Calls in one synchronous stretch are paired by their order, so that a difference in one of three equal widgets isn't blamed on another.
5. Compare the recordings of the same mode with each other. What differs there is noise.
6. Count how often each function calls each other one, in every recording. If that always happens in one mode and never in the other, or much more often, it's a real difference, even at a place with noise. This finds bugs in applications whose framework does everything in one callback that runs again and again. Constant but small differences need at least five recordings per mode. With fewer, the result is inconclusive.
7. Order the findings. Differences in the application's code come first, in the order in which they ran. What a function does after an `await` counts from when it went on, because the reason can be something that happened while it waited. Then come callbacks that run again and again, scripts that only one mode loads, together with the calls of their functions from code that didn't change, and libraries.
8. Find the results of other findings. What a function does after it diverged is probably a result, and so is what its callers do later, and what it starts. If a call that only one mode makes changes when a framework does its work, every function that takes part makes the same number of calls, but in other callbacks. Such a finding is probably a result of the last one before it that changes the number of calls. Results come last, and refer to the finding that has no cause itself.
9. Look for the same thing elsewhere. A finding is about one place, but its function can run several times. If the other mode does the same in another call of the function, or at another point of the same call, the report says that the finding is only true in some calls or at some point.

10. Label what is likely not a bug. A call that is only there because B loads another script gets the doubt `extra-code`, unless the code that calls it changed. A script that only A loads gets none, because B may have failed to load it. These findings come after the others, but they still count for the verdict.

How often a loop repeats depends on time if it's a timer or has an `await` in it. So the number of repeats is no divergence, but the report lists numbers that never overlap. It is a divergence if only one mode waits between the calls of a loop. In other loops, one more iteration is a divergence.

Noise is only what changes within a mode. We compared 16 small applications with themselves, in three browsers, five recordings per version. If all responses took a random time of up to 300 ms, none of the 48 comparisons diverged. If the versions always had different delays, because one was slower or because other responses came first, 20 of 96 did. All of them were in five applications that react to time: a request that times out, a spinner, a search that the user interrupts, updates that arrive before or after the first data, and a page that the first response decides. There, the calls really are different. With `--vary-latency`, the proxy delays the responses to `fetch()` and `XMLHttpRequest` at random in both modes, so that a race with such a response ends in both ways in both of them. It's an option, because a real difference in such a race then looks like noise too.

The comparison needs functions that are the same in both modes. Another bundler or minifier changes too many of them: names, the order of modules, and code that moves from one function to another. That's a limit of this design.

## Explaining

With `compare --explain`, both versions run three more times after the comparison. `focusOf()` picks the functions to look at: for the first three findings, the function in which the versions diverge, its callers, and what it calls. Both the proxy and the page find them by the hash of their text, which is the same in both versions, and wrap their expressions with `__ftT()`.

The page describes each value in words, such as `<button#save>`, with the browser's own getters, so it calls no code of the application. It reports each value of an expression once, and each new sequence of values in a call, because the values in a loop only mean something in their order. Such a sequence is sent as one step after another one, so what many calls have in common is only sent once. An expression has at most 100 steps in all of its calls together. If there are more, the recorder knows that some are missing, and the report doesn't claim that a loop ended. These values never go into a recording, and the recordings of these runs are deleted.

With a scenario, `withPauses()` changes how the user behaves in these runs: they wait until the application is quiet before each step, for at most a second, and also between moving the mouse and clicking. Playwright does both at once, so everything that an application starts on `mouseover` races with the click. Before the recordings are deleted, `markTiming()` compares them like the first ones. A finding that isn't there anymore gets the doubt `timing`. In doubt it gets none: it's enough if something similar is left in the same function, or if there's noise. That's also why this comparison lists what is otherwise left out, such as small differences, which three recordings can't prove.

`addValues()` then compares them. A value counts if every run of one version has it, and none of the other. If one version has no such value, the report shows the ones that both have, and says so. An expression comes first if everything that it's computed from is the same in both versions, because that's where they start to differ. It doesn't if it reads a property of an object of the application, because the difference then comes from the code that set the property. For an expression in a loop, `stepDifferences()` looks for a call in each version that starts in the same way, and lists the steps in which they differ. If there are several, it takes the ones that have the most in common.

### Conditions

`explain()` also says why only one version makes a call, for the first ten findings about one. The values above are sets for a whole run, which isn't enough: a function runs in many situations, and its conditions differ between them. So `__ftT()` also writes the values into the event log, between the calls. Two more hooks only do that:

- `__ftL()` is around the function in `f(x)`, and around the object before a `?.`.
- `__ftM()` is around the object in `a.b(x)`. The code needs `a.b` as it is, to call it with the right `this`. So the hook returns a proxy whose `get` trap reads `b` from the object once, and returns a function that calls it with the object.

They note whether the value is a function, and the id of a recorded one, which is in its instrumented text. They don't look into objects, because a proxy of the application would notice. The recorder follows them with a `CallObserver`, which knows for each call of a focused function what it evaluated and called, in that order, and who called it. That includes functions that `--transparent` hides. These events never get into a recording, and only the runs for `--explain` have them. They cost about as much time as before: such a run of a React application takes 6 to 7 seconds with and without them. Only the messages of some errors that the browser throws are different, because they quote the source code: `__ftM(...).b is not a function`. If an expression runs 5,000 times, the page stops writing its values, and the calls of its function don't count. The same is true for a function that makes tens of thousands of calls, and for a page that lost events because the stack was full.

`conditionsFor()` reads from the syntax tree what has to be true to get to the call: conditions around it, and earlier ones that can leave the function, a loop or a block. `findReason()` then looks at the calls of the function that came through the same callers as the finding. For each one that didn't make the call:

- If it got to the call, another function ran there. That's only the reason if the code called the target itself in the other version, and always got other functions here. The target can also run for another reason, for example as a getter, or as a method of a custom element that the browser calls.
- Otherwise, the code stopped at the last condition that it evaluated. If that always had the outcome that leads away from the call, and always the needed one in the other version, it's the reason.
- If its last condition had the needed outcome, something else happened, such as an error or an `await` that never ended. Then the reason isn't known.

A wrong reason would be worse than none. So the version without the target must never do it in these calls, and all of them must have stopped at the same condition, which the other version always passed. Calls that did the same in both versions are left out if the calls match one by one. All runs must agree. In a loop, each step must have gone the same way, because the lists can have other elements. A condition that isn't observed, such as the old value in `a ||= b()`, is never the reason.

The step to do next is about the first value that differs, but only if `leadsTo()` finds a way from there to the condition: it's a part of it, or a variable or parameter gets it. Otherwise, it's about the condition.

## Rules for every part

- A script that can't be instrumented runs unchanged, and the recording lists it. Nothing is dropped silently.
- Recordings hold function names, positions and call order. Argument and return values are only recorded with an explicit option, because they can contain personal data.
- The proxy listens on the loopback interface only, and creates a new certificate authority in memory for each run. It never touches the system's trust store.
