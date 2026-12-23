# Single-worker diagnostics

[Team setup](install.md) · [Development checks](../CONTRIBUTING.md)

The single-worker tools exercise an order reconciliation workflow. They use a separate Go service and DSH plugin. The two-worker desktop launchers run independently of them.

| Directory | Responsibility |
| --- | --- |
| [cmd/bridge](../cmd/bridge) | macOS service, member process, status and control commands |
| [internal](../internal) | Worker communication, state and local checks |
| [dsh](../dsh) | The `bridge-single` DSH plugin |
| [checks](../checks) | Synthetic fixtures, protocol tests and optional machine trials |

## Build without starting a session

On macOS with the Go version in [go.mod](../go.mod), run these commands from the repository root. The first build may download Go modules.

```sh
go test -mod=readonly ./...
go build -mod=readonly -o ./bridge ./cmd/bridge
./bridge clock
```

Expect an integer from the macOS uptime clock. The `bridge` executable is ignored by Git. The clock command starts no workers and makes no model requests.

## Trial boundaries

Use `npm test` for the automated JavaScript suites. Running arbitrary scripts in `checks` or desktop trial scripts directly can launch terminals, use an installed desktop, consume model quota or depend on machine power events. Read the specific entry point and provision an isolated account and temporary directories before a manual trial. Never reuse a live socket or point a trial at your regular profile.

Record observations separately for the service, worker and visible client. A successful status query alone cannot demonstrate that a model saw a message or that a user saw a result.
