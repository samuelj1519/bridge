# Run Bridge from source

[Overview](../README.md) · [Checker guide](checkers.md) · [Troubleshooting](#troubleshooting)

Bridge starts a new team for each assignment. It does not install a permanent skill, plugin or background service. Start with the two-worker example. Go and the separate `bridge-single` plugin are unnecessary for this workflow.

## Requirements

Use a regular local macOS account. Install tools from their publishers, start each model client normally and complete sign-in before using Bridge. The launcher checks exact versions of hc, the worker CLIs, and the desktop apps it launches. A newer CLI can change how Bridge recognizes a completed turn.

| Component | Version or requirement | When needed |
| --- | --- | --- |
| [Node.js](https://nodejs.org/) and npm | Tested with Node 26.13.1 and npm 12.2.2 | All team routes |
| System Python | `/usr/bin/python3` with SQLite support | Bundled examples |
| [Herdr Core](https://github.com/herdrdev/herdr-core/releases) | `hc 0.1.23` | Both workers |
| [Codex CLI](https://developers.openai.com/codex/cli/) | `codex-cli 0.179.0` | Worker, even when Codex Desktop leads |
| [Antigravity CLI](https://antigravity.google/docs/install/?tab=cli) | `agy` 1.6.1, 1.6.2 or 1.6.3 | Worker. Native mode needs 1.6.2 or 1.6.3 |
| [Codex Desktop](https://developers.openai.com/codex/app/) | Local command execution, conversation and call IDs | Codex-led work |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/releases) | 0.3.0-rc.4 at `/Applications/DeepSeek Harness.app` | DSH-led work |
| Herdr desktop | 0.1.21 at `/Applications/Herdr.app` | Native terminals only |

The command-line tools must be executable on your terminal's `PATH`. Keep the same versions throughout a run. The worker CLIs use the local user's usual sign-ins under the home directory. The launcher's workers do not inherit a custom `CODEX_HOME`. Work in an account where you trust the local programs and other processes.

## Get the source

```sh
git clone https://github.com/samuelj1519/bridge.git
cd bridge
node --version
hc --version
codex --version
agy --version
/usr/bin/python3 --version
npm run check
```

If you already have the source, start in the directory containing `package.json`. The default team route uses built-in Node modules. Only native mode needs a package install.

`npm run check` verifies local links, package versions, launcher help and sample results, including rejection of the broken query. It does not check online access. For a visual tour run `npm run preview` and open the printed `file:` URL. The layout demo can simulate extra workers. Live desktop runs use two.

## Start one task

Read the [checker](../team/examples/check-query) before launching. It runs as your user. Source material, goals, drafts and check feedback may reach online models. Each new run can use quota. Prepare the goal before starting the ten-minute timer.

> Fix the CSV export query. Export every matching task exactly once from any starting page. Keep the project and state parameters, sort by numeric ID, and preserve the downstream header contract. Return only the complete SQLite query.

Choose one launcher. Keep its terminal open and record the **Run directory** path. Do not edit the input, program files or preferences during the task.

### Codex Desktop

```sh
node team/codex-desktop.mjs --source team/examples/export.sql --check "$PWD/team/examples/check-query"
```

1. Copy the entire line beginning with `[$bridge-team](` from the terminal. The link is specific to this run.
2. In a **new local conversation**, paste that link and the goal in **one message**. A new task requires a new link.
3. Optionally open the printed `console.html` URL in a browser. Leave the page next to its supporting files. Closing the read-only page does not stop the workers.

The desktop command tool must be able to run `node`, read the temporary skill and exchange files in the run's `mailbox`. The host supplies `CODEX_THREAD_ID` and `CODEX_TOOL_CALL_ID`. If either is missing, stop and check the environment. Never invent caller IDs or disable platform protections.

### DeepSeek Harness Desktop

Check the bundled CLI if necessary.

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" --version
```

Confirm the regular app is signed into a DeepSeek account and handles `dsh://` links. Save your work, quit the regular app with **Command-Q** and run the launcher.

```sh
node team/desktop.mjs --source team/examples/export.sql --check "$PWD/team/examples/check-query"
```

The launcher creates a dedicated profile, workspace and plugin link. The DSH adapter reads the existing login from `DSH_HOME` or `~/.dsh`. Use an absolute path if you set `DSH_HOME`.

1. Wait for **Assign to team** and the source filename in the first empty root conversation. If you see the welcome or login screen, quit this window and check the regular app. Do not sign in again or enter a key here.
2. Send the goal as plain text once. Keep this conversation open. Do not fork it, attach files, queue a second turn or retract queued messages.
3. While work is running, you can ask to see a worker or request a revision, for example “Show agy and add a one-line SQL comment about sorting. Review the revised file.” The active step may finish first. Up to eight updates fit within the same action budget. Keep each message and any combined revision instruction within 4,096 UTF-8 bytes.
4. Stop sending updates once review passes or final verification starts. New input at that point can interrupt delivery. Wait for **Delivered**, expand **Show result and file path** and follow the verification steps below.

### Native terminals

The default launcher creates a worker process for each assignment. The console renders its latest screen and retains earlier snapshots. For two persistent interactive terminals, install the locked dependency from the repository root, then append `--native` to **one** desktop launch command.

```sh
npm run setup:native
node team/codex-desktop.mjs --native --source team/examples/export.sql --check "$PWD/team/examples/check-query"
```

The install replaces `team/native/node_modules` and disables package scripts. For DSH, substitute `team/desktop.mjs` and quit the regular desktop first. Native mode trusts a new, private, empty worker directory for this Codex run. Use LF line endings and omit control characters.

Herdr shows Codex CLI on the left and agy on the right. One worker can be idle while the other replies. Do not type into the panes or accept prompts there. Account details and source text can appear on screen. In native mode the browser and DSH console show assignment summaries. Herdr closes when the team shuts down.

## Verify and save

Look for **Verified file** and the result in the original conversation. The desktop receipt is `terminal/complete.json` under the printed run directory. A draft, a worker's exit or `delivery.txt` alone does not confirm delivery.

Replace the directory below with the exact path from your launcher. The commands check the recorded SHA-256, run two independent sets of sample checks, and save a private copy without overwriting a previous export.

```sh
run='/private/tmp/bridge-team-REPLACE'
(
  set -e
  umask 077
  test ! -e "$run/terminal/cancelled"
  node tools/receipt.mjs "$run"
  team/examples/check-query < "$run/delivery.txt"
  /usr/bin/python3 -IB team/examples/verify-export.py < "$run/delivery.txt"
  dest="$(mktemp -d "$HOME/Bridge-result-XXXXXX")"
  cp "$run/delivery.txt" "$dest/export.sql"
  cp "$run/terminal/complete.json" "$dest/receipt.json"
  printf 'Saved to %s\n' "$dest"
)
```

Expect `cases=30 bad_headers=0 bad_rows=0`. The second checker includes IDs outside the first sample range. For a different task, use its own checker and output extension. Save files promptly. Temporary directories may be reclaimed.

Quit the dedicated DSH window with **Command-Q** and wait for the launcher to finish before reopening your regular desktop. Check `isolation.json` if shutdown reports an error. For native runs, `native-closed.json` records session verification and cleanup.

## Options and limits

- Give `--source` one nonempty UTF-8 text file and `--check` the absolute path to a [trusted executable](checkers.md). The input and result are each limited to 32 KiB. Keep the goal under 4,096 bytes.
- Use `--compact` to shorten the assignment instructions while retaining original material, the current draft and checks. Compatible with `--native`. Savings depend on the task and model.
- The launcher reads supported model preferences. Codex Desktop uses the selected conversation. The two CLIs have separate preferences. See [model selection and usage](architecture.md#model-selection-and-usage).
- The team stops at ten assignments, sixteen actions or ten minutes. It processes one assignment at a time. Revising a file requires review of its new version.
- For a DSH headless run, use `node team/run.mjs --help`. This separate entry expects `--goal`, uses Flash and writes `complete.json` at the run root. It has no desktop console or native mode.

## Troubleshooting

| Symptom | Recovery |
| --- | --- |
| A command is missing or a version is rejected | Check `command -v hc codex agy` and each version in the launching terminal. Check `mise which` if you use mise. Verify that the executable can run with system tools on the worker PATH. |
| A model setting cannot be verified | Check for a custom provider, Codex profile or unsupported value. Use a per-run preference file if needed. |
| Codex cannot confirm a call | Check the original link, desktop permissions and the run deadline. Keep the terminal open. Avoid repeating a request that may already have reached a worker. |
| DSH has no team prompt | Confirm the regular instance is closed and the installed version, login and URL handler match. Use the first dedicated conversation. |
| The native team is not ready | Check sign-ins, app and CLI versions, `ws` installation and line endings. Stop the task first. Start a fresh run without `--native` for process mode. |
| File delivered but desktop receipt unavailable | Check `terminal/complete.json` and verify the file before retrying. A completed file may exist even when the launcher could not return the receipt to the desktop. |
| No completion receipt | Check for `terminal/cancelled` and the latest checker or stop record in `work.jsonl`. If neither terminal record exists, the task may still be running or startup may have failed. |

## Stop and remove

Press **Ctrl+C** in the launching terminal. DSH also supports its native stop control. Closing the viewer or stopping only a Codex conversation may leave the launcher waiting. Existing model charges cannot be reversed. Confirm shutdown before retrying with a fresh run.

After saving your result, inspect and remove only that run's printed directory. It can contain input, drafts, answers, IDs and logs. Worker CLIs may also retain their own history. To uninstall, remove your dedicated source copy when no tasks are active. Preserve any local work, account directories and other projects. Never delete a live application's lock files.
