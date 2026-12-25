# JavaScript Call Flow Tracing Proxy

Records how a web application executes, and finds the place where two versions of it diverge.

Does your application behave differently with a new framework, after an upgrade, or after a refactoring? This tool records every function call in both versions, and points to the place to look at first. It records each version several times, and leaves out what also changes between two recordings of the same version, such as the order of two responses.

```sh
js-call-flow-tracing-proxy compare http://localhost:3000 http://localhost:4000
```

```
verdict: diverged
summary: A and B diverge in `Widget#start`: only A calls `Widget#finish`.

#1 missing, start here
  what: In `Widget#start`, only A calls `Widget#finish`
  in: Widget#start (/app.js:28:2)
  after: Widget#start > arrow 1 (/app.js:31:31)
  a: Widget#finish (/app.js:48:2)
  source in a: /app.js
    30 | 		render(this.element, items);
    31 | 		await Promise.all(items.map((item) => this.loadDetails(item)));
  > 32 | 		this.finish();
       | 		     ^^^^^^
  next: Open /app.js:32:8, and find out why B doesn't call `Widget#finish` there.
```

It needs no changes to the application. A proxy instruments the JavaScript on its way to the browser, so it also works on production code that is delivered over HTTPS and protected with a Content Security Policy. It works in Chromium, Firefox and WebKit.

## Install

> [!NOTE]
> The first version isn't on npm yet, and its name and commands can still change.

Until then, build the package yourself. You need pnpm 12, and a current Node.js 22, 24 or 26:

```sh
git clone https://github.com/IgorMinar/js-call-flow-tracing-proxy.git
cd js-call-flow-tracing-proxy
pnpm install
pnpm pack        # creates js-call-flow-tracing-proxy-0.0.0.tgz
```

Install it in the project of your application, and run it there:

```sh
npm install --save-dev ../js-call-flow-tracing-proxy/js-call-flow-tracing-proxy-0.0.0.tgz
npx js-call-flow-tracing-proxy compare http://localhost:3000 http://localhost:4000
```

- With pnpm, use `pnpm add --save-dev` and `pnpm exec`. In the root of a workspace, `pnpm add` also needs `--workspace-root`.
- If the browser is missing, the error message has the command that installs it. With `--browser chrome`, it uses the Google Chrome that you already have.
- After a change of the tool, run `pnpm pack` and the install command again.

The other examples leave out `npx`.

## Compare two versions

`compare` records both versions five times, and takes turns. The recordings of the same version show what changes from run to run, such as the order of two responses. That is noise, so the report leaves it out.

By default, a recording ends when the application is quiet. To use the application first, write a scenario, in JavaScript (`.mjs`) or TypeScript (`.mts`). It gets a [Playwright page](https://playwright.dev/docs/api/class-page):

```js
// checkout.mjs
export default async (page) => {
	await page.getByRole('button', { name: 'Add to cart' }).click();
};
```

```sh
js-call-flow-tracing-proxy compare http://localhost:3000 http://localhost:4000 --scenario checkout.mjs --html report.html
```

- `--html <file>` writes a report that works offline, and `--json` prints everything for other tools.
- `--transparent <pattern>` hides code, such as a library that only one version has. What it calls counts as called by its caller. The pattern is a part of the URL, or of the path in a source map: `--transparent node_modules/react`. If only one version loads a script, the report suggests a pattern for it, unless it would also hide code of the other version. For [Web Fragments](https://web-fragments.dev), use `--preset web-fragments`.
- `--browser firefox`, `webkit` or `chrome` records another browser. `chrome` is the installed Google Chrome, always with a temporary profile.

The exit code tells scripts and AI agents what happened:

| Code | Meaning                                                    |
| ---- | ---------------------------------------------------------- |
| 0    | The versions are equivalent, or the command did its work   |
| 1    | The versions diverge                                       |
| 2    | Something went wrong, for example in the scenario          |
| 3    | Inconclusive: for example, there are not enough recordings |
| 130  | Canceled with Ctrl+C                                       |
| 129  | Canceled, because the terminal was closed                  |
| 143  | Canceled by another program                                |

## Read the report

The first finding is the place to start. Findings in your own code come before those in libraries, and the ones that are probably a result of another one come last. A finding is about one place. If it starts with "In some calls of" or "At some point in", the other version does the same elsewhere in that function. If a function that behaves differently also has other code in the other version, the report says so. If the application has source maps, the report shows names and positions in your source files.

These make two versions diverge, if they show up in every recording:

- A function calls something that it doesn't call in the other version, or in another order.
- A callback, such as a timer or a listener, doesn't run anymore, or isn't canceled anymore.
- A function doesn't wait anymore, because an `await` is missing.
- A listener runs inside of a call in one version, for example because that call causes the event, and on its own in the other.
- A `catch` block runs in only one version. The report has the error that it caught.

These don't:

- **The order in which responses, timers and events arrive.** It's different in every recording.
- **How often something repeats that depends on time**, such as a timer, or a loop that waits for a server. If the numbers are always different, the report lists them under "different number of repeats".
- **Small differences in the number of calls** need at least five recordings of each version. With fewer, the result is inconclusive, because it could be a coincidence.

An error that nobody caught in only one of the versions makes the result inconclusive, even if all calls are the same.

## Record now, compare later

```sh
js-call-flow-tracing-proxy record http://localhost:3000 --label before --runs 5
# change the application
js-call-flow-tracing-proxy record http://localhost:3000 --label after --runs 5
js-call-flow-tracing-proxy diff recordings/before recordings/after
```

## See what ran

`show` prints a recording as a tree of function calls. The execution tree has everything in the order in which it ran. The causal tree has each callback at the place that asked for it, whenever it ran.

```sh
js-call-flow-tracing-proxy show recordings/before/1 --tree causal
```

## Record your own browser

`proxy` records a browser that you use yourself, until you press Ctrl+C. It prints how to connect the browser.

```sh
js-call-flow-tracing-proxy proxy http://localhost:3000
```

`js-call-flow-tracing-proxy <command> --help` describes all options.

## Use it from code

```ts
import { compareRecordings, formatText, readRecording, recordBoth } from 'js-call-flow-tracing-proxy';

const folders = await recordBoth({ a: 'http://localhost:3000', b: 'http://localhost:4000', out: 'recordings' });
const a = folders.a.map(readRecording);
const b = folders.b.map(readRecording);

const report = compareRecordings(a, b);
if (report.verdict !== 'equivalent') console.log(formatText(report, { recordings: [...a, ...b] }));
```

## What to know before you use it

- **A recording contains the application's source code**, word for word, and the URLs that it loaded. That includes personal data and tokens in inline scripts, in JSONP responses, in code that runs with `eval()`, in the query of a URL and in the messages of errors, also those that the application catches. Reports show parts of it. So only you can read the files, and Git ignores the folder `recordings`. Don't share recordings of an application that you don't own, or that has private code or data. Argument and return values aren't recorded, unless you ask for hashes of return values with `--values`.
- **It never installs a certificate.** To read HTTPS, the proxy creates a certificate authority in memory for each run, and only a browser that was started for this run accepts it.
- **The proxy only listens on your computer.** `compare` and `record` protect it with a random password. While the `proxy` command runs, every program and every user of your computer can use it, and can add something to the recording.
- **It only sees calls of the application's own functions.** If only an argument is different, or a call of a built-in function such as `observer.disconnect()`, it only shows if other code runs because of that. For the same reason, a listener that is never added only shows if its event happens during the recording. So use a scenario that needs all the code you're interested in.
- **If one version is always slower, that can be a difference.** For example, only its requests time out, or only there does the user type the next letter before the results are shown. Then the application really takes another path. `--vary-latency` delays each response to `fetch()` and `XMLHttpRequest` by up to 300 ms, at random. Such a race then ends in both ways in both versions, so it's noise. It doesn't help with other races, for example between a click and a script that is still loading. It also hides other differences at the same place, so it's off by default. Use it for both versions: a note in the report says if only some of the recordings did.
- **Compare versions that were built in the same way.** Another bundler, another minifier, or a development build next to a production build changes the functions themselves, so the report is full of differences that don't matter. Code that a bundler adds is hidden, and new file names and moved code are fine.
- **The application runs slower**, and time stands still while a function runs, so that recordings repeat. If the application waits in a loop until some time has passed, use `--real-clock`.
- **Code that can't be instrumented runs unchanged**, and the report has a warning. Examples are `with` statements, worklets, XHTML, `javascript:` links, inline scripts inside `<svg>`, static imports of `data:` and `blob:` URLs, and code that a service worker creates. Browsers have many ways to run code, so rare ones can also be missing without a warning: for example, a script that sets `location` to a `javascript:` URL, and an event handler attribute that a custom element uses while the application moves it in from another document.

## Development

```sh
pnpm install
pnpm check        # formatting, linting, spelling, types, build and unit tests
pnpm test         # all tests, also those in the three browsers
pnpm dev --help   # runs the command line from the source
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) to contribute, and [AGENTS.md](./AGENTS.md) for the setup that AI coding agents need.

## Design notes

- [The original prototype](./docs/design/0-original-prototype.md): how it worked and where it fell short
- [Choosing the design](./docs/design/1-alternatives.md): three alternatives, the one we're building, and why
- [Architecture](./docs/design/2-architecture.md): the parts and how they fit together

## History

The prototype started as [a pull request to Web Fragments](https://github.com/web-fragments/web-fragments/pull/275).

## License

[MIT](./LICENSE)
