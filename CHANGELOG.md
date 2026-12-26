# callamity

## 0.1.1

### Patch Changes

- [`bd3508b`](https://github.com/IgorMinar/callamity/commit/bd3508b8b2b66a6801f55eb5b0dad2e420f65b7f) Thanks [@IgorMinar](https://github.com/IgorMinar)! - Hide the helpers for object spread and rest that esbuild adds to an application, also when they are minified

  Angular and Vite applications that are built for older browsers have them. A difference in such a helper counted as a difference in the application's own code, so the report left out the differences between libraries, and with them sometimes the actual cause.

## 0.1.0

### Minor Changes

- [`88d0184`](https://github.com/IgorMinar/callamity/commit/88d01847d2d172762ab6bc48a8894cdb92359e89) Thanks [@IgorMinar](https://github.com/IgorMinar)! - feat: record how a web application executes, and find where two versions of it diverge

  The first version. It records every function call of an application in two versions, for example with and without a framework, and points to the first call that differs. What also changes between two recordings of the same version, such as the order of two responses, is left out. The application needs no changes, because a proxy instruments its JavaScript on the way to the browser.

  ```sh
  callamity compare http://localhost:3000 http://localhost:4000 --html report.html
  ```

  - `compare` records both versions and reports where they diverge. The exit code is 0 if they are equivalent, 1 if they diverge, 2 after an error, and 3 if the result is inconclusive.
  - `compare --explain` also shows the values that made them diverge, such as `event.target` being `<wf-document>` instead of `#document`, and the start of a test that reproduces it. In a loop, it shows the steps that differ. If only one version makes a call, it names the condition that decided, or the function that runs there instead. With a scenario, it tells real differences from races with a fast user.
  - `--title Checkout` gives the HTML report a heading.
  - `--label-a native --label-b "web fragment (wf)"` gives the versions names, which reports use instead of A and B. The shortcut in parentheses is optional.
  - `--issues issues.md` writes a bug report for each likely bug, ready to paste into an issue. The HTML report has a button for the same.
  - The report says when a listener never ran because `load`, `DOMContentLoaded` or `pageshow` had already happened, and which differences are likely not bugs.
  - Reports show the difference in your own code first. `--transparent node_modules/react` hides a library, and `--preset web-fragments` hides Web Fragments.
  - `record` and `diff` do the same in separate steps, `show` prints a recording as a tree, and `proxy` records a browser that you use yourself.
  - `--vary-latency` delays responses at random. It's for versions whose servers aren't equally fast.
  - It works in Chromium, Firefox, WebKit and the installed Google Chrome. It never installs a certificate.
  - Reports are available as text, JSON and HTML. The HTML report shows each difference like a diff, below the line of source code that it's about, and has a table of contents that follows you.
  - A recording contains the application's source code, URLs and error messages, so only you can read its files.

  The same is available from code:

  ```ts
  import { compareRecordings, readRecording, recordBoth } from 'callamity';

  const { a, b } = await recordBoth({ a: 'http://localhost:3000', b: 'http://localhost:4000', out: 'recordings' });
  const report = compareRecordings(a.map(readRecording), b.map(readRecording));
  console.log(report.verdict); // 'equivalent', 'diverged' or 'inconclusive'
  ```
