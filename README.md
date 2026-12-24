# JavaScript Call Flow Tracing Proxy

A proxy server that instruments client-side JavaScript on the fly and records the flow of function calls, so that people and AI agents can see how an application really executes.

Unlike most tracing tools, it needs no changes to the application. Because the code is instrumented on its way to the browser, it also works on production code that is delivered over HTTPS and protected with a Content Security Policy.

> [!WARNING]
> This is an early prototype and isn't ready to use. It only traces function declarations, it can't parse some modern JavaScript yet, and the site it instruments is hardcoded.

## Where this is going

The goal is to record an application's execution as a tree of tasks, microtasks and nested function calls, and to compare two recordings of the same application. The comparison should point to the place where the executions diverge, and leave out differences that only come from network latency or timing.

## Development

```sh
pnpm install
pnpm check # formatting, linting, spelling, types, build and tests
pnpm dev   # starts the proxy on port 8081, and restarts it when the code changes
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) to contribute, and [AGENTS.md](./AGENTS.md) for the setup that AI coding agents need.

## Design notes

- [The original prototype](./docs/design/0-original-prototype.md): how it works and where it falls short
- [Choosing the design](./docs/design/1-alternatives.md): three alternatives, the one we're building, and why
- [Architecture](./docs/design/2-architecture.md): the parts and how they fit together

## History

The prototype started as [a pull request to Web Fragments](https://github.com/web-fragments/web-fragments/pull/275).

## License

[MIT](./LICENSE)
