# How Bridge delivers a file

[Run a task](install.md) · [Checker contract](checkers.md)

The desktop conversation chooses what to delegate. The local coordinator owns worker identities, draft versions, check results and the terminal outcome. A terminal image or a model's statement cannot mark a file as delivered.

## One task from start to finish

1. [Setup](../team/setup.mjs) validates the file, checker and versions of the selected tools. It creates a private directory under `/private/tmp`. [hc](../team/hc.mjs) runs with a dedicated session and socket. The deadline includes startup.
2. [Codex Desktop](../team/codex-desktop.mjs) binds a one-run skill to the first valid local conversation. A file mailbox carries ordered requests and receipts. [DSH](../team/desktop.mjs) loads a plugin for one empty conversation in a dedicated profile. Its account adapter refuses login changes.
3. The [work coordinator](../team/work.mjs) accepts consultation, authorship, review and delivery actions. The first valid author owns revisions. Workers receive the goal, original material, applicable updates, current draft and specific assignment. A review goes to a different CLI using a distinct session. A prior consultation is recorded.
4. The checker runs on a proposed file. Review requires a checked version. Any new draft must be checked again. In DSH a [revision request](../team/desktop/steering.js) blocks delivery of the stale draft, including while a required detail is pending. A request only to change the view does not revise the file.
5. After the leader requests delivery, [verification](../team/host.mjs) compares the request, responses, same-version checks, immutable draft and output bytes. The launcher stops the team and publishes the [terminal decision](../team/desktop-outcome.mjs). If the final desktop acknowledgement is lost, inspect the existing receipt before deciding to start over.

## Two ways to run workers

The default [process adapter](../team/cli.mjs) uses structured output from `codex exec` and agy. Each assignment runs in its own hc terminal. A revision resumes the author's prior session. The [work console](../team/desktop/client.js) presents available screen snapshots and checker feedback.

The [native service](../team/native/service.mjs) keeps two interactive terminals open in [Herdr](../team/native/herdr.mjs). It requires a matching assignment, session and structured reply. An ambiguous handoff stops dispatch instead of automatically retrying. Switching modes requires a new task.

## Model selection and usage

The [preference reader](../team/models.mjs) selects supported fields. It does not copy your whole environment into a worker.

| Client | Source |
| --- | --- |
| Codex Desktop | The model chosen for the leading conversation |
| Codex CLI | Simple top-level `model` and `model_reasoning_effort` in `~/.codex/config.toml` |
| agy | Model label and effort in `~/.gemini/antigravity-cli/settings.json` |
| DSH Desktop | Supported DeepSeek account model settings under `DSH_HOME` or `~/.dsh`. A base patch can override the desktop profile. The fallback is Flash. |

Unsupported profiles or custom providers may stop startup. A per-run override can point `BRIDGE_MODEL_PREFERENCES` at an absolute path to a JSON file. For example, `{"codex":{"effort":"low"}}` requests lower effort for the worker. Unlisted clients use their normal selection. Explicit agy model names are CLI identifiers. The `dsh` key and `required: true` for that key apply only to a DSH desktop leader.

The console breaks down known usage by worker and stage. A provider may omit parts of a reading. Codex Desktop leader usage is unavailable. agy can report cache reads separately or as a point-in-time snapshot. Missing readings remain unknown. Usage and screen updates cannot approve a delivery. Opening the console or changing its layout makes no model request.

## Recovery boundary

Only the first terminal decision wins. An interrupted task cannot switch leaders, resume from a previous run or revoke a request already sent. A receipt verifies local consistency at delivery. It does not protect against someone with write access to the same local account or prove the output is correct for every input. Retain the artifact and an independent check appropriate for your use case.
