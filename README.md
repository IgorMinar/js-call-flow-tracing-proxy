# <img src="https://raw.githubusercontent.com/IgorMinar/callamity/main/docs/logo.svg" alt="" width="36" height="36"> Callamity

Records how a web application executes, and finds the place where two versions of it diverge.

Does your application behave differently with a new framework, after an upgrade, or after a refactoring? This tool records every function call in both versions, and points to the place to look at first. It records each version several times, and leaves out what also changes between two recordings of the same version, such as the order of two responses.

```sh
npx callamity compare http://localhost:3000 http://localhost:4000
```

```
verdict: diverged
summary: A and B executions start to diverge in `Widget#start`: only A calls `Widget#finish`.

#1 missing, start here
  what: In `Widget#start`, only A calls `Widget#finish`
  in: Widget#start (/app.js:28:2)
  after: Widget#start > arrow fn 1 (/app.js:31:31)
  a: Widget#finish (/app.js:48:2)
  source in a: /app.js
    30 | 		render(this.element, items);
    31 | 		await Promise.all(items.map((item) => this.loadDetails(item)));
  > 32 | 		this.finish();
       | 		     ^^^^^^
  next: Open /app.js:32:8, and find out why B doesn't call `Widget#finish` there.
```

With `--html report.html`, you get the same as a page, with the source code around each difference:

![A report. Its summary says where the two versions start to diverge. Below, the first difference is shown like a diff in the source code.](https://raw.githubusercontent.com/IgorMinar/callamity/main/docs/report.png)

It needs no changes to the application. A proxy instruments the JavaScript on its way to the browser, so it also works on production code that is delivered over HTTPS and protected with a Content Security Policy. It works in Chromium, Firefox and WebKit.

## Install

You need a current Node.js 22, 24 or 26. Install the package in the project of your application, start both versions of the application, and compare them:

```sh
npm install --save-dev callamity
npx callamity compare http://localhost:3000 http://localhost:4000
```

- With pnpm, use `pnpm add --save-dev` and `pnpm exec`. In the root of a workspace, `pnpm add` also needs `--workspace-root`.
- If the browser is missing, the error message has the command that installs it. With `--browser chrome`, it uses the Google Chrome that you already have.
- Before version 1.0, a new minor version can change commands, options and the format of reports. The [release notes](https://github.com/IgorMinar/callamity/blob/main/CHANGELOG.md) say what changed.

To compare an application with and without Web Fragments, see [Test compatibility with Web Fragments](#test-compatibility-with-web-fragments).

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
callamity compare http://localhost:3000 http://localhost:4000 --scenario checkout.mjs --html report.html
```

- `--html <file>` writes a report that works offline, and `--title Checkout` gives it a heading.
- `--json` prints everything for other tools.
- `--label-a native --label-b "web fragment (wf)"` gives the versions names. Reports then use them instead of A and B. The part in parentheses is optional: a shortcut for places with little room, such as the lines of a diff.
- `--issues <file>` writes a bug report in Markdown for each likely bug, see [File an issue](#file-an-issue).
- `--transparent <pattern>` hides code, such as a library that only one version has. What it calls counts as called by its caller. The pattern is a part of the URL, or of the path in a source map: `--transparent node_modules/react`. If only one version loads a script, the report suggests a pattern for it, unless it would also hide code of the other version. For [Web Fragments](https://web-fragments.dev), use `--preset web-fragments`.
- `--browser firefox`, `webkit` or `chrome` records another browser. `chrome` is the installed Google Chrome, always with a temporary profile.

### Find the reason

`--explain` goes one step further. If the versions diverge, it runs both again, and compares the values of the expressions in the functions around the first differences: variables, properties, conditions, and what calls returned.

```sh
callamity compare http://localhost:3000 http://localhost:4000 --explain
```

```
  values: These are from all calls of the function that the expression is in, not only from the call above. Values that both versions have are left out, and so are the ones that aren't in every recording. The most likely reason comes first.
    `document.evaluate(p, document, null, 9, null).singleNodeValue` (/app.js:1:27), in `find`
      a: <p>
      b: null
      starts here: what it's computed from is the same in both
    `find('//p')` (/app.js:4:29), in the function at /app.js:4:20
      a: <p>
      b: null
  test: the start of one for testharness.js, which can need more of the page
    | test(() => {
    | 	// A: <p>, B: null
    | 	// The page needs a <p>
    | 	assert_not_equals(document.evaluate("//p", document, null, 9, null).singleNodeValue, null);
    | }, 'document.evaluate("//p", document, null, 9, null).singleNodeValue');
```

If only one version makes a call, `--explain` also looks for the condition that decided about it:

```
#1 missing, start here
  what: In `open`, only A calls `show`
  reason: decided by `dialog?.hidden` (/app.js:1:30): `false` in A, `true` in B
```

The condition can also be the same. Then both versions get to the call, and another function runs there, for example because a script replaced it:

```
  reason: both versions get to the call of `shop.push` (/app.js:3:23), but in B, it runs another function: `shop.push` (/wrapper.js:1:36)
```

A function of the browser has no source code, but the report names it, and says if it belongs to another frame. Each frame has its own functions, so that one doesn't have the changes that a script such as Zone.js made in this frame:

```
  reason: both versions get to the call of `button.addEventListener` (/app.js:3:23), but in B, it runs another function: the browser's `addEventListener` of another frame
```

The report only has a reason if all recordings agree and nothing is left open. For example, it has none in these cases:

- The other version makes the call as well, but not as often.
- The steps of a loop, or the calls of the function, didn't all go the same way. Then nobody knows which ones belong together.
- An error decided about it, or the function has other code in the other version.
- An event calls the function, and only one version adds the listener.

In a loop, the report compares the steps, and only shows the ones that differ. Neighbors with the same values are joined, as in `steps 2 to 8`:

```
    `t.parentNode` (/app.js:640:33), in `isInDocument`
      a, step 1: #document
      b, step 1: <wf-document>
      a, step 2: null
      b, step 2: #shadow-root of <web-fragment-host>
      a, step 3: (not reached)
      b, step 3: null
```

"Starts here" means that the inputs of the expression are the same in both versions, but its result isn't. That is usually the browser API, or the framework around it, that behaves differently. If the expression doesn't need anything from the application, the report has the start of a test for [testharness.js](https://web-platform-tests.org/writing-tests/testharness.html), which is what web-platform-tests use.

With a scenario, the user also waits before each step this time, and between moving the mouse to a button and clicking it. A difference that is gone then is a race with the user, and the report says so.

The report then contains real values, such as texts and URLs. The recordings with the values are deleted right away.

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

The HTML report shows each difference like a diff: below the line of source code is what each version does, and what differs in it is highlighted. The names of functions lead to the source code, and show where that is in a tooltip.

The first finding is the place to start. Findings in your own code come before those in libraries. Then come the ones that are likely not bugs, with the reason under `doubt`, and last the ones that are likely side effects of another one. A finding is about one place. If it starts with "In some calls of" or "At some point in", the other version does the same elsewhere in that function. If a function that behaves differently also has other code in the other version, the report says so. If the application has source maps, the report shows names and positions in your source files.

These make two versions diverge, if they show up in every recording:

- A function calls something that it doesn't call in the other version, or in another order.
- A callback, such as a timer or a listener, doesn't run anymore, or isn't canceled anymore.
- A function doesn't wait anymore, because an `await` is missing.
- A listener runs inside of a call in one version, for example because that call causes the event, and on its own in the other.
- A `catch` block runs in only one version. The report has the error that it caught.

If a listener for `load`, `DOMContentLoaded` or `pageshow` never runs because the event had already happened when it was added, the report says that too, and has the start of a test:

```
  too late: in B, `load` had already happened when the listener was added
```

There are two reasons for a `doubt`. They don't change the verdict or the exit code, and it's still up to you to decide:

- **Only B loads this script.** It's often the framework or the page around the application. To hide it, use `--transparent`.
- **It doesn't happen when the user waits before each step.** That's a race, which a fast user can still cause. The tool only knows this with `--explain` and a scenario.

These don't make two versions diverge:

- **The order in which responses, timers and events arrive.** It's different in every recording.
- **How often something repeats that depends on time**, such as a timer, or a loop that waits for a server. If the numbers are always different, the report lists them under "different number of repeats".
- **Small differences in the number of calls** need at least five recordings of each version. With fewer, the result is inconclusive, because it could be a coincidence.

An error that nobody caught in only one of the versions makes the result inconclusive, even if all calls are the same.

## File an issue

```sh
callamity compare http://localhost:3000 http://localhost:4000 --explain --issues issues.md
```

`issues.md` then has a bug report for each likely bug: what each version does, the values that differ, the start of a test, the source code, and how the code got there. The HTML report has a button that copies the same text for any finding that isn't a result of another one.

Read it before you publish it, because it contains code, URLs and values of the application. The tool can't know what is intended, and it doesn't look for the reason inside of a framework. The test comes from the recordings, and never ran.

## Test compatibility with Web Fragments

An application should do the same in a [web fragment](https://web-fragments.dev) as on its own. To check yours, start it twice:

- **native:** the application on its own, without an app shell
- **web fragment:** the same build of the application, as a fragment in your app shell

Then compare the two at the same path:

```sh
npx callamity compare http://localhost:3000/shop http://localhost:4000/shop \
  --label-a native --label-b "web fragment (wf)" --preset web-fragments \
  --scenario shop.mjs --explain \
  --title "Shop + Web Fragments" --html report.html --issues issues.md
```

`--preset web-fragments` hides the code of Web Fragments itself, so that the report is about your application. The scenario uses the application like a user, because many differences only show after a click or a navigation. The same one works for both versions, because Playwright also finds elements in the shadow root of a fragment:

```js
// shop.mjs
export default async (page) => {
	await page.getByRole('link', { name: 'Shoes' }).click();
	await page.getByRole('heading', { name: 'Shoes' }).waitFor();
};
```

If the versions are equivalent, your application made the same calls in the fragment. Otherwise, open `report.html` and start with #1. The code of your app shell only runs in one version, so it's under "Likely not bugs". To hide it, use the `--transparent` option that the report suggests.

### Report an issue to Web Fragments

Each likely bug in the report can be a bug in Web Fragments. To report one:

1. Try the latest version of `web-fragments`, and look for the name of the API in the [open issues](https://github.com/web-fragments/web-fragments/issues), for example `document.evaluate`.
2. Copy the bug report: use the button "Copy as an issue" below the difference, or take it from `issues.md`.
3. Read it, and remove what shouldn't be public. It contains code, URLs and values of your application. For the same reason, don't attach `report.html` or the recordings of a private application.
4. [Open a new issue](https://github.com/web-fragments/web-fragments/issues/new/choose), paste the report, and add your version of `web-fragments`. A link to a small application that shows the problem helps the most.

If you aren't sure whether it's a bug, ask in the [discussions](https://github.com/web-fragments/web-fragments/discussions). Every report helps, thank you! 💛

## Record now, compare later

```sh
callamity record http://localhost:3000 --label before --runs 5
# change the application
callamity record http://localhost:3000 --label after --runs 5
callamity diff recordings/before recordings/after
```

## See what ran

`show` prints a recording as a tree of function calls. The execution tree has everything in the order in which it ran. The causal tree has each callback at the place that asked for it, whenever it ran.

```sh
callamity show recordings/before/1 --tree causal
```

## Record your own browser

`proxy` records a browser that you use yourself, until you press Ctrl+C. It prints how to connect the browser.

```sh
callamity proxy http://localhost:3000
```

`callamity <command> --help` describes all options.

## Use it from code

```ts
import { compareRecordings, formatText, readRecording, recordBoth } from 'callamity';

const folders = await recordBoth({ a: 'http://localhost:3000', b: 'http://localhost:4000', out: 'recordings' });
const a = folders.a.map(readRecording);
const b = folders.b.map(readRecording);

const report = compareRecordings(a, b);
if (report.verdict !== 'equivalent') console.log(formatText(report, { recordings: [...a, ...b] }));
```

## What to know before you use it

- **A recording contains the application's source code**, word for word, and the URLs that it loaded. That includes personal data and tokens in inline scripts, in JSONP responses, in code that runs with `eval()`, in the query of a URL and in the messages of errors, also those that the application catches. Reports show parts of it. So only you can read the files, and Git ignores the folder `recordings`. Don't share recordings of an application that you don't own, or that has private code or data. Argument and return values aren't recorded, unless you ask for hashes of return values with `--values`. With `--explain`, the report has real values from the functions around the first differences, also what users typed there.
- **It never installs a certificate.** To read HTTPS, the proxy creates a certificate authority in memory for each run, and only a browser that was started for this run accepts it.
- **The proxy only listens on your computer.** `compare` and `record` protect it with a random password. While the `proxy` command runs, every program and every user of your computer can use it, and can add something to the recording.
- **It only sees calls of the application's own functions**, and `--explain` only looks for values once they diverge. If only an argument is different, or a call of a built-in function such as `observer.disconnect()`, it only shows if other code runs because of that. For the same reason, a listener that is never added only shows if its event happens during the recording. So use a scenario that needs all the code you're interested in.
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
