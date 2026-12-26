---
'callamity': minor
---

Show how the code got to a difference as a call stack

In the HTML report, the path to a difference now looks like the call stack of a debugger: the innermost function is at the top, each one has its file and line, and a line marks each async boundary. The calls inside of libraries are behind a button.

```
render                                  cart.ts:22
load                                    cart.ts:12
── async: await in load ──────────────────────────
Show 12 library calls
── async: click listener ─────────────────────────
the script /assets/app.js
```

The path also says when a function went on after an `await`. A very long path lost the async boundaries in its middle, and now keeps them.

In JSON, an `await` is a step with `"type": "async"` and `"cause": "await"`. The steps in the middle of a long path that aren't there are now `{ "type": "left-out", "count": 355 }`. Before, they were a step with `"type": "root"`.
