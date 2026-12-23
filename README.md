# Bridge

[![Check](https://github.com/samuelj1519/bridge/actions/workflows/check.yml/badge.svg)](https://github.com/samuelj1519/bridge/actions/workflows/check.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-147766.svg)](LICENSE)

**Give one desktop conversation a text file and a goal. Get back a checked revision.**

Bridge lets [Codex Desktop](https://developers.openai.com/codex/app/) or [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) coordinate Codex CLI and agy on macOS. [Herdr Core](https://github.com/herdrdev/herdr-core) (`hc`) manages the workers. You supply a local program that decides whether the output meets your requirements.

[Run from source](docs/install.md) · [Write a checker](docs/checkers.md) · [How delivery works](docs/architecture.md) · [Contribute](CONTRIBUTING.md)

![Simulated work console showing a revised SQL query on the left and a second worker reviewing the same version on the right](docs/assets/console.png)

*The offline preview uses synthetic data. In a desktop run, two workers take turns. You can watch both native terminals in Herdr.*

## A concrete example

The [sample SQL query](team/examples/export.sql) exports only the current page. You need every matching task exactly once, and the downstream CSV reader expects a particular header.

1. Your desktop agent assigns the draft. The [checker](team/examples/check-query) tries five filters from four different starting pages.
2. If the draft drops a filter or returns `id` instead of `task_id`, the author gets the failure in the same session and can revise the query.
3. The other CLI reviews that exact version. Bridge checks the bytes and returns the file path and receipt to the original conversation. The source stays intact.

A checker can miss edge cases. The example includes a [second test](team/examples/verify-export.py) with negative, zero and large task IDs.

## Try it offline

Use macOS, Node.js 26 and the system Python 3. These commands need no model account. The preview prints a local URL to open in your browser.

```sh
git clone https://github.com/samuelj1519/bridge.git
cd bridge
npm run check
npm run preview
```

## Run a team

First [check the supported versions and sign-ins](docs/install.md#requirements). Both desktop routes need `hc`, `codex` and `agy`. Online runs use your plan allowances and send task material to the selected providers. Only run checkers you trust.

| Lead from | Start at the repository root | Give the goal |
| --- | --- | --- |
| Codex Desktop | `node team/codex-desktop.mjs --source team/examples/export.sql --check "$PWD/team/examples/check-query"` | Paste the printed skill link and the goal together in a new local conversation. |
| DeepSeek Harness | `node team/desktop.mjs --source team/examples/export.sql --check "$PWD/team/examples/check-query"` | Quit the regular app first. Wait for **Assign to team** in the dedicated window, then send the goal. |

> Fix the CSV export query. Export every matching task exactly once from any starting page. Keep the project and state parameters, sort by numeric ID, and preserve the downstream header contract. Return only the complete SQLite query.

Wait for **Verified file** in the launching terminal. [Check and save the result](docs/install.md#verify-and-save) before the temporary directory disappears. Press **Ctrl+C** there to stop the run.

## What fits in 0.1.0?

- **One input and one output.** Each is UTF-8 text up to 32 KiB. Workers receive task content and return text. They cannot browse a repository, edit project files or run your build.
- **One leader per run.** DSH accepts updates while work is underway. The original author handles revisions. The leader cannot change mid-run.
- **Visible progress.** Open the local console or use the DSH panel. Add [`--native`](docs/install.md#native-terminals) for a live split view. Token totals show coverage because some clients omit usage.
- **Bounded work.** A task lasts up to ten minutes, ten assignments and sixteen team actions. Interrupted runs cannot resume. A local check and a second opinion can still miss a mistake.

The [single-worker experiments](docs/diagnostics.md) are optional. You can skip them for the team workflow.

## Project

[Changelog](CHANGELOG.md) · [Support](SUPPORT.md) · [Security](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [MIT license](LICENSE)

Bridge is an independent project. You install the desktop clients, model CLIs and terminal manager separately.
