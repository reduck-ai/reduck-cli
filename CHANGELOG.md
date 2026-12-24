# Changelog

## [4.1.0](https://github.com/reduck-ai/reduck-cli/compare/v4.0.2...v4.1.0) (2026-12-24)


### Features

* pull gets a script and its shared code as files, and push saves the changed ones as drafts ([#16](https://github.com/reduck-ai/reduck-cli/issues/16)) ([9a8efcf](https://github.com/reduck-ai/reduck-cli/commit/9a8efcfcf7e45712d613acbab711f4ec73fc4cf4))

## [4.0.2](https://github.com/reduck-ai/reduck-cli/compare/v4.0.1...v4.0.2) (2026-12-18)


### Bug Fixes

* a command with no login stops with an error, not process.exit, the bin path is the one npm keeps, and refactors appear in the changelog ([#14](https://github.com/reduck-ai/reduck-cli/issues/14)) ([2d1042c](https://github.com/reduck-ai/reduck-cli/commit/2d1042ce379b23ea4e79592a7771148731a0fabe))

## [4.0.1](https://github.com/reduck-ai/reduck-cli/compare/v4.0.0...v4.0.1) (2026-12-18)


### Bug Fixes

* releases are staged on npm again, so a maintainer approves each version with 2FA, and the release pull request is told the command that approves it ([#12](https://github.com/reduck-ai/reduck-cli/issues/12)) ([bf8d897](https://github.com/reduck-ai/reduck-cli/commit/bf8d8973d586b1ac6ebcdc5b10896ec49cce917f))

## [4.0.0](https://github.com/reduck-ai/reduck-cli/compare/v3.0.1...v4.0.0) (2026-12-18)


### ⚠ BREAKING CHANGES

* the CLI keeps only what reduck api cannot do ([#5](https://github.com/reduck-ai/reduck-cli/issues/5))
* with no --device, a run goes to the one paired extension; an account whose only device is a `reduck local` device must pass --device. The errors of list, read and whoami go to stderr with an "error: " prefix (exit code 1, as before). A Reduck server other than production needs REDUCK_APP_URL as well as REDUCK_MCP_URL.

### Features

* reduck api calls any route of the Reduck API as the signed-in account ([#4](https://github.com/reduck-ai/reduck-cli/issues/4)) ([b36a5ce](https://github.com/reduck-ai/reduck-cli/commit/b36a5cea3825da43f23406b7d61b3c8147700a97))
* run, list, read and whoami call the Reduck API through the SDK ([#2](https://github.com/reduck-ai/reduck-cli/issues/2)) ([e007e2d](https://github.com/reduck-ai/reduck-cli/commit/e007e2d6a1a8bdc872d97117a3010149de2edb5a))
* the CLI keeps only what reduck api cannot do ([#5](https://github.com/reduck-ai/reduck-cli/issues/5)) ([b41b7dc](https://github.com/reduck-ai/reduck-cli/commit/b41b7dcef864d3938bffc904c6bf20858627f0c9))
