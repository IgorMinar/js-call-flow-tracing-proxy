# Contributing

Contributions and suggestions are welcome! 💛 This project follows the same conventions as [Web Fragments](https://github.com/web-fragments/web-fragments/blob/main/CONTRIBUTING.md), where it started.

Please follow our [Code of Conduct](./CODE_OF_CONDUCT.md).

## Found a bug, or missing a feature?

Search the [issues](https://github.com/IgorMinar/js-call-flow-tracing-proxy/issues) first, and [open a new one](https://github.com/IgorMinar/js-call-flow-tracing-proxy/issues/new/choose) if yours isn't there.

- For a **bug**, add a minimal reproduction. A small page that shows the problem is ideal.
- For a **major feature**, outline your proposal in an issue before you write code, so that we can agree on the design.
- **Small features and fixes** can go straight to a pull request.

> [!CAUTION]
> Don't attach recordings of an application that you don't own, or that show private code. A recording contains the application's source code.

## Build and test

You need pnpm 12 and a Node.js version that the `engines` field of [`package.json`](./package.json) allows.

```sh
pnpm install
pnpm check # formatting, linting, spelling, types, build and unit tests
pnpm test  # all tests. Those in browsers need `pnpm exec playwright-core install` once.
```

[AGENTS.md](./AGENTS.md#setup-and-commands) lists the separate commands.

## Submit a pull request

1. Fork the repository, and create a branch from `main`.
2. Make your change, **including tests**.
3. If users can notice the change, run `pnpm changeset` and describe it as a release note.
4. Commit with a message that follows the [guidelines below](#commit-message-guidelines).
5. Push the branch to your fork, and open a pull request.

If we ask for changes, push fixup commits (`git commit --fixup <commit>`), so that reviewers can see what changed. Reply to every review comment with a brief note on how you addressed it, or why you didn't, and resolve the conversation once it's settled. Squash the fixups before the merge.

## Coding rules

- All features and bug fixes **must be tested**.
- All public API **must be documented**.
- New public API and changes to existing public API **must be signed off** by Igor Minar ([@IgorMinar](https://github.com/IgorMinar)). That includes command-line options, exit codes, the recording format and the reports.
- Oxfmt formats the code, Oxlint checks it for mistakes, and cspell checks the spelling.

## Commit message guidelines

```
<type>(<scope>): <short summary>

<body>

<footer>
```

- **Type:** `build`, `ci`, `style`, `dev`, `docs`, `feat`, `fix`, `perf`, `refactor` or `test`.
- **Scope** (optional): `instrument`, `runtime`, `proxy`, `record`, `trace`, `diff`, `report`, `cli`, `docs` or `ai`.
- **Summary:** imperative present tense ("change", not "changed"), no capital letter at the start, no period at the end.
- **Body:** explain why you are making the change, and how the behavior differs from before. Mandatory for all types except `docs`.
- **Footer** (optional): `BREAKING CHANGE: <summary>` with migration instructions, `DEPRECATED: <what>` with the recommended replacement, and references such as `Fixes #<issue number>`.

A commit that reverts another one starts with `revert: `, followed by the header of the reverted commit. Its body says `This reverts commit <SHA>`, and why.
