# Contributing to Bridge

Use [issues](https://github.com/samuelj1519/bridge/issues) to describe a workflow or report a reproducible problem with invented data. Read the [code of conduct](CODE_OF_CONDUCT.md) and use the [security policy](SECURITY.md) for sensitive concerns.

## Start locally

Use macOS with Node.js 26, npm and `/usr/bin/python3`. Run commands from the repository root. The first command exercises the examples, CLI help, local links and package versions. Setup installs the locked WebSocket dependency in `team/native`.

```sh
npm run check
npm run setup:native
npm test
```

The test runner supplies a temporary home. Fixtures simulate model responses. No provider sign-in is needed. The packaged DSH runtime is required for its model preference suite. Other optional cases report skips when their prerequisites are absent. For more coverage, point the runner at local installations of hc, Playwright and Chromium and opt into macOS sandbox checks.

```sh
BRIDGE_TEST_HC="$(command -v hc)" BRIDGE_TEST_SANDBOX=1 \
BRIDGE_PLAYWRIGHT=/absolute/path/to/node_modules/playwright \
BRIDGE_CHROMIUM=/absolute/path/to/chromium npm test
```

For the [single-worker tools](docs/diagnostics.md), install the Go toolchain specified in [go.mod](go.mod). The first run may download Go modules.

```sh
npm run test:go
go vet -mod=readonly ./...
```

Run `npm run preview` for UI changes. Open the printed local page and check wide and narrow layouts with two and eight members. The preview simulates the display. Online desktop trials are separate, use provider quota and can retain conversation history.

## Submit a change

1. Read [how delivery works](docs/architecture.md). Keep a change focused and include a reproducible test for the behavior it affects. For delivery changes, include a case that must refuse delivery.
2. Use synthetic fixtures. Keep credentials, terminal captures, machine paths, generated dependencies and run directories out of Git. Preserve executable bits on checkers.
3. Update affected instructions and examples. Use an imperative commit subject such as `fix: reject receipts from a different draft`. Run `git diff --check`.
4. Open a pull request against `main`. State the observable change, evidence, skipped checks and remaining limitations. The offline macOS workflow never needs provider credentials.
