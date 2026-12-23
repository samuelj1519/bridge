# Define what counts as done

A Bridge task has one original file, a goal and a local executable. The author and reviewer each return text. The launcher sends the proposed file to the checker on standard input. The checker is part of your trusted computing environment. Review it before running it.

## Try a rejection first

From the source root, compare the paginated query and the [expected result](../team/examples/expected/export.sql).

```sh
team/examples/check-query < team/examples/export.sql
```

This should exit **1** and report a mismatch. It is supposed to catch the pagination bug.

```sh
team/examples/check-query < team/examples/expected/export.sql
/usr/bin/python3 -IB team/examples/verify-export.py < team/examples/expected/export.sql
```

Both should exit **0**. The first checks the contract over 20 combinations. The second recomputes 30 combinations with different IDs, filters and pagination arguments.

## Checker contract

| Input or result | Meaning |
| --- | --- |
| Standard input | Complete candidate bytes, including any final newline. No filename argument. |
| Working directory | The directory containing the resolved checker executable. Use a fixed local fixture if the check needs reference data. |
| Environment | `PATH=/usr/bin:/bin` and `LANG=en_US.UTF-8`. Use an absolute interpreter path. |
| Exit 0 | Accept this check. Independent review and final verification are still required. |
| Exit 1 | Reject this draft. Explain the failed constraint and expected result so the leader can request a revision. |
| Other exit codes, timeout or excessive output | Stop the run. Use exit 2 for unusable input or checker failures. |
| Limits | 10 seconds. Up to 4,096 bytes across stdout and stderr. Bridge reads stdout first and uses stderr if stdout is empty. |

Give the program execute permission. Pass an absolute path to `--check`. A checker runs with your own filesystem permissions. Avoid evaluating model output as code, shell commands or unrestricted database queries. Keep diagnostics free of secrets because workers can see feedback.

## Adapt the sample

For a recurring task, keep an immutable reference file alongside the checker and derive expected values from that reference. Before using models, try a correct result, an incorrect result of the same length, missing values and an invalid reference. Assert which exit code you expect.

- [Task list](../team/examples/check-csv) checks the **specific** 23 open IDs from the [three-page fixture](../team/examples/tasks.json). It cannot check an arbitrary list.
- [Column rename](../team/examples/check-column) permits one replacement. It also rejects a changed filter or missing final newline.
- [Reconciliation](../team/examples/check-ledger) checks CSV structure, integer amounts and sorting. A structurally valid file can still have the wrong totals. The [independent recalculation](../team/examples/verify-ledger.mjs) illustrates how to test a separate business rule.

To use your own task, replace the sample paths and start a new run. Keep both files unchanged for its duration.

```sh
node team/codex-desktop.mjs --source "/absolute/path/to/input.txt" --check "/absolute/path/to/checker"
```

State the output format, rules, exceptions and stop conditions in the goal. Do not ask the workers to inspect other paths. They receive the source through the job itself.
