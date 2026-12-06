# Contributing to grok-memory

Thanks for taking the time to contribute! 🎉 Bug reports, ideas, docs fixes and code are all welcome.

## Table of contents

- [Code of Conduct](#code-of-conduct)
- [Reporting bugs](#reporting-bugs)
- [Suggesting features](#suggesting-features)
- [Development setup](#development-setup)
- [Pull request process](#pull-request-process)
- [Coding guidelines](#coding-guidelines)
- [Commit messages](#commit-messages)

## Code of Conduct

This project follows our [Code of Conduct](CODE_OF_CONDUCT.md). By participating you agree to uphold it.

## Reporting bugs

1. Search [existing issues](https://github.com/myn4ki/grok-memory/issues) first. Your bug may already be reported.
2. Open a new issue using the **Bug report** template and include:
   - the exact command or configuration you ran,
   - expected and actual behaviour,
   - Node.js version, OS and the Grok model used.
3. **Never paste your `XAI_API_KEY`** or other secrets into issues or logs.

Security vulnerabilities must **not** be reported publicly. See [SECURITY.md](SECURITY.md).

## Suggesting features

Open an issue using the **Feature request** template. Describe the problem first, then your
proposed solution. Small, focused proposals are the easiest to accept.

## Development setup

Requirements: **Node.js 20+** and git. There are no dependencies to install.

```bash
git clone https://github.com/myn4ki/grok-memory.git
cd grok-memory
npm test
```

To try the CLI against the real API, export a key from the [xAI console](https://console.x.ai):

```bash
export XAI_API_KEY="xai-..."
```

## Pull request process

1. Fork the repository and create a branch from `main`: `git checkout -b feat/short-description`.
2. Make your change and **add or update tests** in `test/`.
3. Run `npm test` and make sure it passes.
4. Update `README.md` and `CHANGELOG.md` (under *Unreleased*) if behaviour changes.
5. Open a pull request and fill in the template. Link related issues with `Closes #123`.

A maintainer will review your PR, usually within a few days. Please be patient and responsive to feedback.

## Coding guidelines

- **Zero runtime dependencies.** Use Node.js built-ins (`fetch`, `node:fs`, `node:test`, ...).
- ES modules, 2-space indentation, single quotes, semicolons.
- Keep pure logic in `src/` and side effects (I/O, process, network) at the edges so they stay testable.
- All Grok calls go through `src/grok.js`. Do not call the API from other modules directly.
- Error messages should tell the user what to do next.

## Commit messages

We use [Conventional Commits](https://www.conventionalcommits.org):

```
feat(scope): add something new
fix: correct a bug
docs: update README
```

Thank you for helping make grok-memory better! 💙
