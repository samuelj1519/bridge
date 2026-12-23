# Security policy

Security fixes target the current source on `main`. Use the latest reviewed revision before starting a new task.

## Report privately

Use **Report a vulnerability** on the [Security page](https://github.com/samuelj1519/bridge/security) when available. If the option is missing, [request a private contact channel](https://github.com/samuelj1519/bridge/issues/new) with only the subject “Private security contact requested”. Wait for a private channel before sharing details.

In private, describe the affected revision, platform, impact and a minimal reproduction using invented data. Omit credentials, account files and real conversation history from every report.

## Before you run a task

- Read the [checker contract](docs/checkers.md). Run only a trusted checker. The program receives untrusted generated text.
- Use material you may share with all selected providers. A dedicated launcher profile still uses local model sign-ins. Terminal views and model histories can expose task content.
- Treat the run directory, skill link and local console as private. Do not share them or expose them over a network.
- Check the [receipt](docs/install.md#verify-and-save) and independently inspect output before applying or executing it. File digests detect mismatched bytes. Anyone able to rewrite all local evidence can also replace a digest.
