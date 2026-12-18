# Contributing

## Setup

```bash
pnpm install
pnpm build    # bundles src/ into dist/index.js
pnpm check    # type check, formatting, and README.md against the output of --help
pnpm format   # formats the code; pnpm check fails on a file it would change
pnpm test     # unit tests
node dist/index.js --help
```

The flock tests build apps against the flock page runtime. They download it once
from `https://flock.reduck.ai/client/` into `tests/.runtime/`. Set
`FLOCK_RUNTIME_DIR` to use a folder that holds the runtime, or
`REDUCK_FLOCK_URL` to download it from another host.

## Environment variables

| Variable                   | Default                        | Use                                                          |
| -------------------------- | ------------------------------ | ------------------------------------------------------------ |
| `REDUCK_API_KEY`           | none                           | Authenticate with an API key, not OAuth.                     |
| `REDUCK_MCP_URL`           | `https://mcp.reduck.ai`        | The Reduck MCP: sign-in and `skill`.                         |
| `REDUCK_APP_URL`           | `https://reduck.ai`            | The Reduck API that the commands call.                       |
| `REDUCK_FLOCK_URL`         | `https://flock.reduck.ai`      | The flock host.                                              |
| `REDUCK_CONFIG`            | `~/.config/reduck/config.json` | Where the credentials are kept.                              |
| `REDUCK_EXPERIMENTAL`      | none                           | `1` shows the experimental commands.                         |
| `REDUCK_EXTRA_HEADERS`     | none                           | A JSON object of headers to send with each request.          |
| `REDUCK_EXTRA_AUTH_PARAMS` | none                           | A JSON object of query parameters to add to the sign-in URL. |

## README.md

The blocks of README.md that show a command's output are generated. After a
change to a command's help, run `pnpm readme`.

## Live smokes

`smoke:auth` uses a temporary config file and stub servers, and never touches
yours; CI runs it after the build. `smoke:cli` calls the real REST API with your
own account, so build and sign in first:

```bash
pnpm build
node dist/index.js login
```

`smoke:cli` runs `api me`, `api scripts` and `run` through the built binary. It needs
a script that your account can list and run, given as `PROBE`. Pick a script
with a stable output and give a part of that output as `EXPECT`:

```bash
pnpm smoke:auth
PROBE=<host>/<slug> EXPECT=<substring> pnpm smoke:cli
```

The run uses your paired extension, so one must be paired to your account. Set
`REDUCK_APP_URL` and `REDUCK_MCP_URL` to test another Reduck server.

## Releases

release-please keeps one pull request open, **chore: release x.y.z**: the next
version, computed from the commits merged into `main` since the last release
(`fix:` a patch, `feat:` a minor, `feat!:` or `BREAKING CHANGE` a major), and
its changelog. Merging it releases: release-please tags `v<version>` and
creates the GitHub release, then **Publish** stages the package on npm, with
provenance.

A staged version cannot be installed until a maintainer approves it, on
npmjs.com or with `npm stage approve <id>`: **Publish** comments the release
pull request with that command, and writes it in the summary of its run
(`npm stage list` also shows the waiting ones).
The approval asks for 2FA. A version published without it would read as
a trust downgrade to pnpm's `trustPolicy: no-downgrade`, which refuses it.

GitHub runs no workflow on a pull request that its own token opened, so the
release pull request has no CI. It changes only the version and `CHANGELOG.md`,
and **Publish** builds and tests the release commit before it stages it. If
GitHub cancels the run of a merged release pull request behind a newer one,
run **Publish** by hand: it releases what is merged and untagged.
