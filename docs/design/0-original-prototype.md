# The original prototype

This describes the design the project started with in October 2025, what works, and where it falls short. The results come from running the prototype's transform on small samples and from reading its source.

## How it works

1. A proxy built on `http-mitm-proxy` listens on port 8081. It creates its own certificate authority in `~/.http-mitm-proxy` and decrypts HTTPS traffic with it.
2. A browser is started with `--proxy-server`, so that all its traffic goes through the proxy.
3. For one hardcoded host, `js.stripe.com`, the proxy buffers each `text/javascript` response and passes it through `transform()`.
4. `transform()` parses the code with `recast`, adds a `console.debug()` call as the first statement of each function declaration, and prints the code again.
5. The function calls show up in the browser's console, one line per call:

   ```
   js.stripe.com/v3/: → foo@1:0
   ```

6. For HTML responses from the same host, the proxy removes the `Content-Security-Policy` header.

## What's good about it

- The application needs no changes, no build step and no source access. Production code works too.
- A proxy works with any browser, because it needs nothing from the browser's debugging protocol.
- Rewriting the code records every call. A sampling profiler misses short functions.

These are the reasons to keep a rewriting proxy as the starting point for comparison.

## Where it falls short

### Parsing

`recast` uses Esprima by default, which doesn't know recent JavaScript. A script that contains any of these fails to parse:

| Syntax             | Example             | Result               |
| ------------------ | ------------------- | -------------------- |
| Optional chaining  | `a?.b`              | `Unexpected token .` |
| Nullish coalescing | `a ?? b`            | `Unexpected token ?` |
| Class fields       | `class A { x = 1 }` | `Unexpected token =` |
| Dynamic import     | `import('x')`       | `Unexpected token (` |

### Coverage

- Only function declarations are traced. Arrow functions, function expressions and class methods aren't.
- Only `text/javascript` responses are rewritten. Scripts served as `application/javascript`, inline scripts, inline event handlers, `eval()` and `new Function()` aren't.

### Correctness

- The log call is inserted before the directives. `function s() { "use strict"; … }` becomes sloppy mode, which changes what the application does.
- Exported functions are logged without a position, as `g@undefined:undefined`.
- The whole file is printed again from the syntax tree. `transform()` returns a source map, but the proxy drops it.

### Output

- Only entries are logged, not exits. The output is a flat list, so the call tree can't be rebuilt from it.
- Nothing says which task or microtask a call belongs to, or what scheduled it.
- The log exists only in the browser's console. It isn't stored, and there is no way to compare two runs.

### Safety and upkeep

- Removing the whole Content Security Policy changes how the application behaves, for example by letting blocked scripts run.
- `http-mitm-proxy` was last released in November 2023.
