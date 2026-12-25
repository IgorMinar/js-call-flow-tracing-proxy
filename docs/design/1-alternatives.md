# Choosing the design

The [original prototype](./0-original-prototype.md) showed that a proxy can trace an application without touching its code. This page compares three better designs, says which one we're building, and explains why.

The measurements come from throwaway experiments in December 2026, in Chromium 159, Firefox 159 and WebKit 27.2 as shipped with Playwright, on one Mac that was also busy with other work. Read the timings as comparisons between options, not as promises.

## What the design must do

1. Record every function call an application makes, with no changes to the application.
2. Work in Chromium, Firefox and WebKit.
3. Compare two recordings of the same application, and point to where the executions diverge.
4. Leave out differences that come from the network, timers or scheduling.
5. Be easy to run for someone who was asked to send us a trace.

## Is timing really noise?

Mostly, yes. This is what we found:

- **Network latency and scheduling** change the order of tasks. They don't change the order of calls inside one task, or inside the microtask queue.
- **Garbage collection** can't interrupt running JavaScript. A program can only notice it through `WeakRef`, `FinalizationRegistry`, and elapsed time.
- **Reading the clock** causes the most trouble. React's scheduler, for example, looks at the time to decide when to pause rendering. With a real clock, 8 recordings of the same React page gave 7 or 8 different call trees.
- **Some order changes are real.** If two responses write to the same variable, the application behaves differently depending on which arrives first. The tool has to report that as a race, not hide it.

## Is an execution a tree?

Yes, but there are two useful trees:

- The **execution tree** is what the browser did: tasks, which contain microtasks, which contain nested function calls. It's a good way to look at one recording. It's useless for comparing two, because it was different in all 30 of 30 recordings of an unchanged test application.
- The **causal tree** puts each callback under the call that scheduled it, no matter when it ran. A `fetch().then(render)` always sits in the same place, however long the response took. With loops folded, this tree was identical in 30 of 30 recordings, in all three browsers. Folding hides how often a loop ran, so the counts have to be compared separately.

We record one stream of events and build both trees from it. We show the first and compare the second.

## Does it work with Web Fragments?

We tried the idea on `web-fragments` 0.8.2, the released version, with a prototype and two small applications. Each one ran on its own, as a pierced fragment, and as a fragment loaded by a soft navigation.

- **A React page with about 66,000 calls** gave exactly the same causal tree in all three modes and all three browsers.
- **A page that uses many browser APIs** gave the same tree in Chromium and WebKit. In Firefox, everything after a `requestAnimationFrame()` call was missing when the page ran as a fragment. That's a real bug: Firefox doesn't run animation frames in hidden iframes. [It's already fixed](https://github.com/web-fragments/web-fragments/commit/23a2cf25c532f617b42fa037d28f92bc363bafea) in the Web Fragments repository, and we didn't tell the prototype about it.

We also learned that Web Fragments' own functions have to be left out of the comparison. When they were traced too, the trees differed by thousands of lines. Without them, they were identical again.

## Three alternatives

All three use the same instrumentation, trace format and comparison. They differ in how the instrumented code reaches the browser.

### 1. A rebuilt rewriting proxy

The proxy stays, and everything inside it is replaced: a current parser that handles every kind of function, a runtime that records what scheduled each callback, a trace file, and a comparison of causal trees. The tool starts the browser itself with a temporary profile, so nobody has to install a certificate.

- **For:** it works in all three engines and on production sites, and the application doesn't change. In a test with 70 known calls, including `eval()`, workers and iframes, it caught all 70 in every engine.
- **Against:** it's the most work, because the proxy has to handle HTTPS, compression, Content Security Policy and integrity checks correctly.

### 2. A Playwright recorder

The same instrumentation, delivered through Playwright's request interception instead of a proxy.

- **For:** there are no certificates or proxy settings, and a script can repeat the same user actions in both recordings.
- **Against:** it only runs in Playwright's own browser builds. It holds back streamed HTML until the response is complete, which changes how a streaming application behaves. In Firefox and WebKit it also misses some scripts that are loaded through service workers.

### 3. Server middleware or a bundler plugin

The application's own server or build adds the instrumentation. Web Fragments could ship this in its gateway.

- **For:** there's no proxy, no certificate and no special browser.
- **Against:** the application has to change, scripts from other origins aren't traced, and the same middleware must also run without Web Fragments to make the comparison fair.

## The choice

**We're building the first one, the rebuilt proxy.** It's the only one of the three that needs no changes to the application, works on production sites and keeps HTML streaming. Streaming matters here, because Web Fragments streams fragments into the page.

The instrumentation is a separate module with a small interface, so the other two can be added later without redoing the hard part. For local development, the proxy also gets a reverse mode: open `http://localhost:<port>` in any browser, with no certificate or proxy settings at all.

## What we rejected

| Approach                                | Why not                                                                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Firefox's built-in JavaScript tracer    | Complete and doesn't change the code, but it only exists in Firefox and was about 860 times slower on a React benchmark. It's useful for checking our own results. |
| V8's `--trace` flag                     | Chromium only, about 149 times slower, and it doesn't say where a function is defined.                                                                             |
| Sampling profilers and Chrome's tracing | They miss short functions. In our test they saw 6 or 7 of 58 functions.                                                                                            |
| V8's precise coverage                   | Exact call counts, but no order. We use it to check that we miss nothing.                                                                                          |
| Browser extension                       | Only Firefox lets an extension rewrite responses.                                                                                                                  |
| Service worker                          | Misses the first page load and conflicts with the application's own service worker.                                                                                |
| Replay.io, rr                           | They replay one recording exactly. Comparing two different recordings remains unsolved.                                                                            |

## The parts

### Rewriting JavaScript: `oxc-parser` with our own insertions

| Tool                        | Parse and rewrite 2.9 MB of minified code | Valid test262 programs rejected | Keeps the original text |
| --------------------------- | ----------------------------------------- | ------------------------------- | ----------------------- |
| **`oxc-parser`** (VoidZero) | **106 ms**                                | 7 of 20,222                     | yes                     |
| `meriyah`                   | 142 ms                                    | 0                               | yes                     |
| `acorn`                     | 215 ms                                    | 270                             | yes                     |
| Babel 8                     | 938 ms                                    | 0                               | no                      |
| SWC                         | 2,829 ms, without rewriting               | 225                             | no                      |
| `recast`                    | 3,223 ms                                  | depends on its parser           | mostly                  |

Oxc has no plugin API for custom JavaScript transforms yet. It's possible to change the syntax tree and print it with `oxc-codegen`, but that reformats the whole file. So we parse with `oxc-parser`, and insert short pieces of text at the right offsets ourselves. Nothing is printed from the syntax tree, so the application's code stays exactly as it was between the insertions. `meriyah` is the fallback, and it also handles code created in the page with `eval()` or `new Function()`, because it's small and written in JavaScript.

`yuku`, a newer native parser, was about as fast as `oxc-parser`. We chose `oxc-parser` because it rejected fewer valid programs, 7 instead of 30.

Each function body is wrapped in `try { … } finally { … }`. Wrapping return values instead looks simpler, but it records the exit too early when a `finally` block still has work to do.

### Source maps

They're useful for more than debugging this tool:

- **In the report**, they turn a position in a minified bundle into the original file, line and function name.
- **For matching functions** between two different builds, they matched 97.9% of functions in a test. Comparing the structure of the code matched 85.1%, and is the fallback when there are no source maps.

### The proxy: Node's own `http`, `http2` and `tls`

`http-mitm-proxy` hasn't been released since November 2023 and corrupted Brotli and Zstandard responses in our tests. `mockttp` is well maintained, but it holds back a whole response before changing it, which breaks streaming.

### Comparing recordings

Compare the causal trees from the top, skip identical parts, and align the rest. One recording of each version isn't enough: with artificial races added, a single pair of recordings gave false alarms for most unchanged applications, and five of each gave none. So the tool records each version several times, and only reports differences that show up every time.

## Dependencies

| Package                     | License    | Used for                                      |
| --------------------------- | ---------- | --------------------------------------------- |
| `oxc-parser`                | MIT        | Parsing JavaScript in the proxy               |
| `meriyah`                   | ISC        | Fallback parser, and code created in the page |
| `parse5`                    | MIT        | Reading HTML while it streams                 |
| `ws`                        | MIT        | Receiving trace data from the page            |
| `@jridgewell/trace-mapping` | MIT        | Reading the application's source maps         |
| `playwright-core`           | Apache-2.0 | Starting browsers                             |

Development only: TypeScript, Vitest, tsdown, cspell and changesets, as in Web Fragments, Oxfmt and Oxlint, `fast-check` for property tests, and React and Web Fragments as applications to test with.

## Known limits

- Instrumented code runs slower: 1.1 to 1.8 times on React benchmarks, and up to 3.8 times on tight numeric loops.
- Code that depends on very deep recursion can run out of stack sooner. In one test, 5,000 nested calls still worked and 7,000 didn't. Generators that call themselves with `yield*` reach about half of the depth.
- An application that inspects itself can notice the instrumentation, for example through extra lines in `Error.stack`, or through the browser's message about a value that can't be iterated with `yield*` or `for await`.
- With Trusted Types, a `default` policy gets the instrumented code of `eval()` instead of the original. In Chromium and WebKit, a new script whose code comes from a text node also runs, although the browser would refuse it.
- In code that `new Function()` or `(0, eval)()` creates, a relative `import()` is relative to the page, and not to the script that creates the code.
- On plain HTTP, other than for `localhost`, browsers don't tell the proxy what a request is for. So a script that the application loads with `fetch()` contains trace calls there.
- The `srcdoc` attribute of an iframe has the changed document. The runtime hides it from the application, except in CSS selectors, in XPath, and in the `nodeValue` and `textContent` of the attribute node.
- A few calls are shown below the caller of a function, or without a parent, instead of in the function itself. `await using` makes them to dispose of something, and the browser makes them to close an iterator if a function ends while it waits in some array patterns, such as `const { a: [b = await c] } = d` or `a = [b = await c] = d`. It's the same in every recording, so it doesn't cause false differences.
- A custom element that observes an attribute such as `onclick` gets two more calls of `attributeChangedCallback()`, with instrumented code as one of the values. A customized `<script>` element that gets its code after it was added gets them for `type`.
- A mutation observer also gets what happens in an element that was removed earlier in the same task. It misses that if the application adds a script or an event handler attribute in between, because the runtime then changes for a moment what the observer watches.
- While a page loads, mutation observers can run before promise callbacks that were registered earlier. That only happens after changes by a script without instrumentation, or by a custom element that is part of the HTML.
- While a page loads, scripts can read instrumented code in templates and in declarative shadow roots, and in the last inline script that the browser has read, until it runs. If an application adds several scripts at once, the first ones can read it in the others.
- In an iframe with `sandbox="allow-same-origin"`, but without scripts, nothing removes the inserted code. The page around it can read it.
- The attribute `integrity` of a script or a link moves to the end of its attributes.
- If a `catch` block catches a `Proxy`, the runtime calls the proxy's traps to read the name and the message of the error.
- In Chromium, once an iframe is removed, its `queueMicrotask()` and its mutation observers don't call functions of the page around it anymore.
- If a page uses the same file as code and as data, or as a script and as a module, the browser loads it again for each use, because it gets different answers.
- The virtual clock doesn't change performance entries, such as those of `performance.mark()`, and the time of animations. They show the real time, so they can be ahead of `performance.now()`.
- Two iframes of the same origin inside a page of another origin are recorded like separate windows, because the runtime finds the others through the windows around them. A call from one to the other has no caller in the recording, and their virtual clocks can differ by up to 50 ms.
- We haven't tested a production site that uses Web Fragments, Safari itself, or a regular Firefox release yet.
