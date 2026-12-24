<p align="center">
  <img src="https://cdn.reduck.ai/logo-full-dark.png" alt="Reduck" width="300" />
</p>

# Reduck CLI

[![npm]](https://www.npmjs.com/package/@reduck-ai/cli) ![](https://img.shields.io/badge/Node.js-22%2B-brightgreen?style=flat-square)

[npm]: https://img.shields.io/npm/v/@reduck-ai/cli.svg?style=flat-square

Reduck CLI is a command-line tool that connects your browser to [Reduck](https://reduck.ai) and lets you discover, run, and chain saved browser automation scripts, all from your terminal.

## Get started

1. Authenticate:

    ```bash
    npx @reduck-ai/cli@latest login
    ```

2. Find a script, and read the inputs it takes:

    ```bash
    npx @reduck-ai/cli@latest api scripts q=linkedin
    npx @reduck-ai/cli@latest api scripts/reduck/linkedin.com/get_profile
    ```

3. Run it:

    ```bash
    npx @reduck-ai/cli@latest run --script reduck/linkedin.com/get_profile publicId=williamhgates
    ```

## Authentication

`npx @reduck-ai/cli@latest login` runs an OAuth2 PKCE flow against the authorization server the MCP advertises, requesting tokens for the MCP and for the REST API, which the commands call. Credentials are stored in `~/.config/reduck/config.json` (mode `0600`) and refreshed automatically; `logout` clears them.

You can also authenticate with an API key by setting `REDUCK_API_KEY`.

## Reference

The commands, as `--help` prints them.

### All commands

<!-- from: npx @reduck-ai/cli@latest --help -->

```text
Usage: npx @reduck-ai/cli@latest [options] [command]

Run Reduck scripts against your browser.

Options:
  -V, --version                     output the version number
  -h, --help                        display help for command

Commands:
  login                             Sign in to Reduck in your browser.
  logout                            Sign out: revoke the saved credentials and
                                    remove them.
  skill [name]                      Print Reduck skill docs to stdout. Public:
                                    you do not need to sign in.
  run [options]                     Run one or more saved scripts on your
                                    browser, through the paired extension.
                                    Repeat --script to run several at once, each
                                    on its own browser.
  pull [options] <script>           Get a script and the shared code it imports
                                    as files, to read and edit them.
  push [options] [dir]              Save what changed since `reduck pull`: a
                                    script as a draft, shared code as its next
                                    version.
  api [options] [path] [fields...]  Call a route of the REST API as your account
                                    and print the response.
  help [command]                    display help for command

Some commands are experimental and hidden from this list. Set REDUCK_EXPERIMENTAL=1 to show them.
```

<!-- /from -->

### `run`

<!-- from: npx @reduck-ai/cli@latest run --help -->

```text
Usage: npx @reduck-ai/cli@latest run [options]

Run one or more saved scripts on your browser, through the paired extension.
Repeat --script to run several at once, each on its own browser.

Options:
  --script <addr...>  A script to run: its address ([<handle>/]<host>/<slug>)
                      followed by its key=value args, e.g. `--script
                      linkedin.com/get_post url=… max=5`. Bare addr = your own;
                      a handle prefix (@user, or a project like reduck for the
                      official scripts) = that owner's public script. Arg values
                      are coerced to the script's type: plain `siret=913…` stays
                      a string, pass JSON for arrays/objects (`ids=[1,2]`). Bind
                      a file input with `file:<input>=<path>` (e.g.
                      `file:attachment=./banner.png`). The file, up to 50 MB, is
                      uploaded before the run, and the page gets it under the
                      input's name, so pass the script's own name input if it
                      has one (send_email: attachmentName). Repeat --script to
                      run several at once, each on its own browser (see
                      --sequential to chain them instead). (default: [])
  --sequential        Chain the --script list through ONE browser, in order,
                      instead of running them at once: each script inherits the
                      previous one's cookies, page and navigation (not its
                      result). Stops at the first failure. Use it when a script
                      needs the state another leaves behind (sign in, then act).
  --device <id>       Target a specific registered device (id from `reduck api
                      devices`) instead of auto-picking the paired extension.
  --out <dir>         Directory to deliver downloaded files into, under their
                      real names (default: ~/Downloads).
  --version-id <id>   Run a specific version instead of the current one (id from
                      `reduck api scripts/<handle>/<host>/<slug>/versions`).
                      Only for single-script runs.
  -h, --help          display help for command

Runs on your browser through the paired extension, or pass --device <id>
to choose a device. Prints the script's result as JSON on stdout (pipe it
to jq). Find a script with `reduck api scripts q=<words>`, and the inputs it
takes with `reduck api scripts/<handle>/<host>/<slug>`. Read the steps of a
run with `reduck api runs/<run-id>/trace`.
Repeat --script to run several at once, each on its own browser — stdout is then a
JSON array, one result per script, in the order given, and one failing does not stop
the others. Add --sequential to chain them through one browser instead (in order,
stopping at the first failure — the rest then report that they never ran, so the array
still has one entry per script). Exit code 0 iff every script succeeded. Set
REDUCK_APP_URL and REDUCK_MCP_URL to use another Reduck server, and run
`npx @reduck-ai/cli@latest login` once per server.

Examples:
  $ npx @reduck-ai/cli@latest run --script linkedin.com/get_profile_info username=williamhgates
  $ npx @reduck-ai/cli@latest run --script reduck/linkedin.com/get_post url=…   # official scripts
  $ npx @reduck-ai/cli@latest run --script news.ycombinator.com/top --device 4f3c…   # a specific device
  $ npx @reduck-ai/cli@latest run --script reduck/mail.google.com/send_email to=me@example.com subject=Hi attachmentName=banner.png file:attachment=./banner.png   # file input
  $ npx @reduck-ai/cli@latest run --script site.com/a --script site.com/b   # both at once, a browser each
  $ npx @reduck-ai/cli@latest run --sequential --script site.com/login --script site.com/scrape max=5   # chain, one browser
  $ REDUCK_APP_URL=https://app.example.com REDUCK_MCP_URL=https://mcp.example.com npx @reduck-ai/cli@latest run --script example.com/title
```

<!-- /from -->

### `pull`

<!-- from: npx @reduck-ai/cli@latest pull --help -->

```text
Usage: npx @reduck-ai/cli@latest pull [options] <script>

Get a script and the shared code it imports as files, to read and edit them.

Arguments:
  script       The script's address: [<handle>/]<host>/<slug>.

Options:
  --out <dir>  The folder to write to (default: ./<handle>/<host>/<slug>).
  --history    Get the older versions too, in history/.
  -h, --help   display help for command

The folder holds:
  current/         the live version: code.ts (or code.js), input.json and
                   output.json (its schemas), version.json (its settings)
  v16/             a draft, one folder each
  history/v12/     an older version, with --history
  libs/<host>.ts   the shared code that these versions import as lib:<host>

To change the script, edit the folder of a draft, or copy current to a new
folder and edit the copy. Then save with `reduck push`. A pull never replaces
a change that you did not push.

Examples:
  $ npx @reduck-ai/cli@latest pull example.com/get_title
  $ npx @reduck-ai/cli@latest pull @user/example.com/get_title --out ./get_title --history
```

<!-- /from -->

### `push`

<!-- from: npx @reduck-ai/cli@latest push --help -->

```text
Usage: npx @reduck-ai/cli@latest push [options] [dir]

Save what changed since `reduck pull`: a script as a draft, shared code as its
next version.

Arguments:
  dir            The folder that `reduck pull` made. (default: ".")

Options:
  --note <text>  Why you made the change, kept with each version saved.
  -h, --help     display help for command

A changed draft is saved in place. A new folder, such as a copy of current or a
folder that you renamed, becomes a new draft. A changed file of libs/ becomes the
next version of that shared code. The live versions do not change until you
promote, except that the first version of a new shared code is live at once.
Exit code 0 only if every change was saved.

A run of a draft loads the live version of its shared code, not the one that you
pushed. To bring an older version back, put its code in a copy of current.

Examples:
  $ cd @user/example.com/get_title && cp -r current fix   # then edit fix/code.ts
  $ npx @reduck-ai/cli@latest push --note "Read the new title"
  $ npx @reduck-ai/cli@latest run --script example.com/get_title --version-id <version_id>
  $ npx @reduck-ai/cli@latest api -X POST scripts/@me/example.com/get_title/versions/<version_id>/promote
  $ npx @reduck-ai/cli@latest api -X POST scripts/@me/example.com/lib/versions/<number>/promote   # shared code
```

<!-- /from -->

### `api`

<!-- from: npx @reduck-ai/cli@latest api --help -->

```text
Usage: npx @reduck-ai/cli@latest api [options] [path] [fields...]

Call a route of the REST API as your account and print the response.

Arguments:
  path                   The route, such as /api/me or runs/<id>/logs. Omit it
                         to list the routes.
  fields                 key=value (a string) or key:=json (a JSON value).

Options:
  -X, --method <method>  GET, POST, PUT, PATCH or DELETE. Default: GET, or POST
                         with --input.
  --input <file>         Send the JSON body in this file. Use - for stdin.
  -H, --header <header>  Add a header, "Name: value". Repeat it to add more.
  -h, --help             display help for command

The fields of a GET or a DELETE go into the query. The fields of another
method make a JSON object body. The response body goes to stdout, as
indented JSON when it is JSON. On an HTTP error, the command writes the
error to stderr and exits with code 1. The requests use the API version of
this CLI. To use another API version, add -H "Reduck-Version: <date>".

Examples:
  $ npx @reduck-ai/cli@latest api                     # list the routes
  $ npx @reduck-ai/cli@latest api /api/me
  $ npx @reduck-ai/cli@latest api runs page_size:=5
  $ npx @reduck-ai/cli@latest api runs/<run-id>/logs
  $ npx @reduck-ai/cli@latest api -X PATCH devices/<device-id> name=Laptop
  $ npx @reduck-ai/cli@latest api -X POST connectors/profiles --input profile.json
```

<!-- /from -->

## Experimental features

Features in early access are enabled per account. Their commands are hidden from `--help` unless
`REDUCK_EXPERIMENTAL=1` is set, and still work when invoked directly.

A command belonging to a feature your account is not enabled for returns `403`. Request early
access at https://form.reduck.ai or contact Reduck at contact@reduck.ai

## Reporting bugs

Reach out on [Discord](https://discord.com/invite/MPBQWCVTAq).

## License

MIT
