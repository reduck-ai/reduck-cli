#!/usr/bin/env node

import { homedir } from "node:os";
import { basename, join } from "node:path";
import { existsSync, openAsBlob, statSync } from "node:fs";
import { Command } from "@commander-js/extra-typings";
import {
	API_VERSION,
	createReduckClient,
	createRunFile,
	getRun,
	listRuns,
	runScript,
	runScripts
} from "@reduck-ai/sdk";
import { login, logout, resourceAuth } from "./auth.js";
import { extraHeaders } from "./extra.js";
import { extractDetail } from "./errors.js";
import { deliverDownloads } from "./downloads.js";
import { registerFlockCommands, put } from "./flock.js";
import { registerApiCommand } from "./api.js";
import { registerScriptFilesCommands } from "./script_files.js";
import { appTarget, mcpTarget } from "./targets.js";
import { checkForUpdate, VERSION } from "./update.js";
import {
	apiStep,
	batchOutcomes,
	batchOver,
	finished,
	inScriptOrder,
	mimeFor,
	outcomeOf,
	refusalText,
	type RunOutcome,
	type RunRow,
	type RunStep
} from "./runs.js";

function formatError(err: unknown): string {
	if (err instanceof TypeError && err.message === "fetch failed") {
		const cause = (
			err as {
				cause?: {
					code?: string;
					message?: string;
					errors?: { address?: string; port?: number }[];
				};
			}
		).cause;
		const { address, port } = cause?.errors?.[0] ?? {};
		if (address && port)
			return `Could not connect to ${address}:${port}. Is the server running?`;
		const reason = cause?.code ?? cause?.message;
		return `Could not connect to server${reason ? ` (${reason})` : ""}. Is it running?`;
	}
	if (err instanceof Error) return err.message;
	return String(err);
}

process.on("uncaughtException", (err) => {
	console.error(`error: ${formatError(err)}`);
	process.exit(1);
});
process.on("unhandledRejection", (reason) => {
	console.error(`error: ${formatError(reason)}`);
	process.exit(1);
});

// On a classified failure: print the verdict (bucket + actionable line) to stderr
// under the error, and return the two fields to fold into the JSON outcome — so both
// channels carry it. No-op (and {}) on success or an unclassified error. The actionable
// line is the error told to the user, so it is left out when the error already says it
// (an args error), as the MCP's own text does.
function reportVerdict(
	o: RunOutcome,
	prefix = ""
): { errorType?: string; externalMessage?: string } {
	if (!o.errorType) return {};
	const repeats = !o.externalMessage || (o.error ?? "").includes(o.externalMessage);
	console.error(`${prefix}⚠ ${o.errorType}${repeats ? "" : `: ${o.externalMessage}`}`);
	return { errorType: o.errorType, externalMessage: o.externalMessage };
}

// ── run ───────────────────────────────────────────────────────────────────

type RunOpts = ReturnType<typeof runCommand.opts>;

// A script address: [<handle>/]<host>/<slug>. Bare host/slug is
// your own script; a handle prefix addresses that owner's public script — "@user"
// for a user, a bare project handle (e.g. "reduck", the official catalogue) for a
// project. The handle is carried verbatim (the app decodes it). Host and slug are
// flat segments, so the segment count alone tells a 2-part own ref from a 3-part
// owned ref — no marker needed.
function parseScriptAddress(addr: string): { handle?: string; host: string; slug: string } {
	const parts = addr.split("/");
	if (parts.length === 3 && parts.every(Boolean)) {
		const [handle, host, slug] = parts;
		return { handle, host, slug };
	}
	if (parts.length === 2 && parts.every(Boolean)) {
		const [host, slug] = parts;
		return { host, slug };
	}
	return program.error(
		"script must be [<handle>/]<host>/<slug>, e.g. reduck/linkedin.com/get_post"
	);
}

// Commander flattens a repeated variadic option into one token list, so we re-group
// here. One --script occurrence is `<addr> [key=value...]`: a token without `=` is the
// next script's address (starts a step), a `key=value` token is an arg of the current
// step. A `file:<name>=<path>` token binds a file input (a property the script's input
// schema marks { format: "file" }) to a local file. Arg values parse as JSON when they
// can (numbers, booleans, arrays), else the raw string — so `count=5` is 5, `name=bob`
// is "bob".
function parseScriptSteps(tokens: string[]): RunStep[] {
	const steps: RunStep[] = [];
	for (const tok of tokens) {
		const eq = tok.indexOf("=");
		if (eq === -1) {
			steps.push({ ...parseScriptAddress(tok), args: {}, files: {} });
			continue;
		}
		if (eq === 0 || !steps.length)
			program.error(
				`invalid --script token: ${tok} (expected a script address or key=value after it)`
			);
		const cur = steps[steps.length - 1];
		const key = tok.slice(0, eq);
		const raw = tok.slice(eq + 1);
		// `file:<name>=<path>` binds a file input; everything else is an arg.
		if (key.startsWith("file:")) {
			const name = key.slice("file:".length);
			if (!name) program.error(`invalid file token: ${tok} (expected file:<name>=<path>)`);
			cur.files[name] = raw;
			continue;
		}
		try {
			cur.args[key] = JSON.parse(raw);
		} catch {
			cur.args[key] = raw;
		}
	}
	if (!steps.length) program.error("no --script given (use --script <addr> [key=value...])");
	return steps;
}

function assertReadable(step: RunStep, name: string): string {
	const src = step.files[name];
	if (!existsSync(src) || !statSync(src).isFile())
		program.error(`file:${name} (${step.host}/${step.slug}): no such file: ${src}`);
	return src;
}

async function runCmd(opts: RunOpts): Promise<void> {
	const steps = parseScriptSteps(opts.script ?? []);
	if (opts.versionId) {
		if (steps.length !== 1)
			return program.error("--version-id is only supported for single-script runs");
		steps[0].versionId = opts.versionId;
	}

	if (opts.sequential && steps.length < 2)
		return program.error(
			"--sequential needs at least two --script (there is nothing to order)"
		);
	// Before any upload, so a wrong path costs no request.
	for (const step of steps)
		for (const name of Object.keys(step.files)) assertReadable(step, name);

	await appClient(); // fail fast on missing auth

	// One --script → the single-script request (and a single result);
	// two or more → each on its own browser, all at once, unless --sequential chains them
	// through one browser in order (fail-fast).
	const single = steps.length === 1 ? steps[0] : null;
	await runViaApp(steps, single, opts);
}

// ── App runs ────────────────────────────────────────────────────────────────
// `run` goes to the app's run routes, through @reduck-ai/sdk. A file input is uploaded to the
// app first (POST /api/runs/files, then a PUT of its bytes), and the run names it by its id.

/** The credential and the headers of every request of the CLI to the app. */
async function appHeaders(): Promise<Record<string, string>> {
	return {
		...(await resourceAuth(appTarget())),
		...extraHeaders(),
		// The app labels the runs it starts by this prefix as the CLI's.
		"User-Agent": `reduck-cli/${VERSION}`
	};
}

async function appClient() {
	return createReduckClient({ baseUrl: appTarget(), headers: await appHeaders() });
}

type AppClient = Awaited<ReturnType<typeof appClient>>;

const appHost = (): string => new URL(appTarget()).host;

// The longest wait the app's run routes take. Held near it, the command keeps its blocking
// feel; a run that outlives it continues server-side and is read again below.
const RUN_WAIT_SECONDS = 55;
// The pause between two reads of a run that has not ended, when the app gives no Retry-After.
const RUN_POLL_MS = 10_000;

const pollDelay = (response: Response | undefined): number => {
	const seconds = Number(response?.headers.get("retry-after"));
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : RUN_POLL_MS;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The bytes go to storage through the URL the app signs, never through the app, whose requests
// take 4.5 MB at most. The PUT sends only the headers the app gave: the URL is signed, and a
// credential header such as x-api-key would go with the request to the storage host.
async function uploadRunFile(client: AppClient, step: RunStep, name: string): Promise<string> {
	const path = step.files[name];
	const what = `file:${name} (${step.host}/${step.slug})`;
	const { data, error, response } = await createRunFile({
		client,
		body: { name: basename(path), size: statSync(path).size, mime: mimeFor(path) }
	});
	if (!data) throw new Error(`${what}: ${refusalText(error, response?.status, appHost())}`);
	const res = await put(data.upload_url, {
		method: "PUT",
		headers: data.upload_headers,
		// openAsBlob keeps the file on disk and lets fetch stream it, so the CLI never holds
		// the bytes in memory.
		body: await openAsBlob(path)
	}).catch((e: Error) => {
		throw new Error(`${what}: ${e.message}`);
	});
	if (!res.ok) throw new Error(`${what}: the upload got ${res.status} ${res.statusText}`);
	return data.file_id;
}

type Started =
	{ run: RunRow; pollMs: number } | { batchId: string; runs: RunRow[]; pollMs: number };

async function startRuns(
	client: AppClient,
	steps: RunStep[],
	single: RunStep | null,
	opts: RunOpts
): Promise<Started> {
	const fileIds: Record<string, string>[] = [];
	for (const step of steps) {
		const ids: Record<string, string> = {};
		for (const name of Object.keys(step.files))
			ids[name] = await uploadRunFile(client, step, name);
		fileIds.push(ids);
	}
	// With no browser named, the app runs on a cloud browser. `reduck run` runs on the user's own
	// browser, so it names one: the device given with --device, else the paired extension.
	const target = opts.device ? { device_id: opts.device } : { browser: "device" as const };

	if (single) {
		const { handle, host, slug, ...step } = apiStep(single, fileIds[0]);
		const { data, error, response } = await runScript({
			client,
			path: { handle, host, slug },
			body: { ...step, ...target, wait_seconds: RUN_WAIT_SECONDS }
		});
		if (!data) {
			// Arguments the script refuses still make a run, which the refusal names.
			const runId = (error as { run_id?: string } | undefined)?.run_id;
			if (runId) console.error(`run_id: ${runId}`);
			throw new Error(refusalText(error, response?.status, appHost(), steps));
		}
		return { run: data, pollMs: pollDelay(response) };
	}

	const { data, error, response } = await runScripts({
		client,
		body: {
			scripts: steps.map((step, i) => apiStep(step, fileIds[i])),
			...(opts.sequential ? { sequential: true } : {}),
			...target,
			wait_seconds: RUN_WAIT_SECONDS
		}
	});
	if (!data) throw new Error(refusalText(error, response?.status, appHost(), steps));
	return { batchId: data.batch_id, runs: inScriptOrder(data.runs), pollMs: pollDelay(response) };
}

async function readRun(runId: string): Promise<RunRow> {
	const { data, error, response } = await getRun({
		client: await appClient(),
		path: { run_id: runId }
	});
	if (!data)
		throw new Error(`${refusalText(error, response?.status, appHost())} (run_id: ${runId})`);
	return data;
}

// No batch has more than 20 runs (the app's limit): one page holds them all.
async function readBatch(batchId: string): Promise<RunRow[]> {
	const { data, error, response } = await listRuns({
		client: await appClient(),
		query: { batch_id: batchId, page_size: 100 }
	});
	if (!data)
		throw new Error(
			`${refusalText(error, response?.status, appHost())} (batch_id: ${batchId})`
		);
	return inScriptOrder(data.data);
}

async function runViaApp(steps: RunStep[], single: RunStep | null, opts: RunOpts): Promise<void> {
	const outDir = opts.out ?? join(homedir(), "Downloads");
	let started: Started;
	try {
		started = await startRuns(await appClient(), steps, single, opts);
	} catch (e) {
		console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
		process.exitCode = 1;
		return;
	}

	// A run that outlived the wait (device at its concurrency budget, or just slow) continues
	// server-side: read it again until it ends. A batch is read by its own id, which answers for
	// every script, and a lone run by its run id: a run id never answers for a batch.
	if ("run" in started) {
		let run = started.run;
		while (!finished(run)) {
			console.error(`${run.status}… (run_id: ${run.id})`);
			await sleep(started.pollMs);
			run = await readRun(run.id);
		}
		const outcome = outcomeOf(run);
		// Meta channel: the run id, on stderr so stdout
		// stays pure JSON. Printed regardless of outcome — a failed run is still tracked.
		console.error(`run_id: ${run.id}`);
		if (outcome.error !== undefined) {
			console.error(`error: ${outcome.error}`);
			reportVerdict(outcome);
			process.exitCode = 1;
		} else if (outcome.result !== undefined) {
			// Consummate any download envelope: move artifacts out of the local downloads
			// folder to --out (default: ~/Downloads) under their real names, and print the result with
			// `path` rewritten to where the file actually landed.
			console.log(JSON.stringify(await deliverDownloads(outcome.result, outDir), null, 2));
		}
		return;
	}

	let runs = started.runs;
	while (!batchOver(runs, steps.length)) {
		// Running while any script runs, even if others wait: a member that waits is not the
		// batch's whole state.
		const phase =
			runs.some((r) => r.status === "running") || !runs.some((r) => r.status === "queued")
				? "running"
				: "queued";
		console.error(`${phase}… (batch_id: ${started.batchId})`);
		await sleep(started.pollMs);
		runs = await readBatch(started.batchId);
	}

	// Several scripts: one outcome per script, in the order given — always one each, with
	// --sequential reporting the ones after a failure as never having run. Run ids and
	// per-script errors go to stderr (tagged with the script), the results to stdout.
	const outcomes = batchOutcomes(runs, steps.length);
	const delivered: unknown[] = [];
	let failed = false;
	for (let i = 0; i < outcomes.length; i++) {
		const r = outcomes[i];
		const ref = `${steps[i].host}/${steps[i].slug}`;
		if (r.runId) console.error(`run_id[${ref}]: ${r.runId}`);
		if (r.error !== undefined) {
			console.error(`error[${ref}]: ${r.error}`);
			failed = true;
			delivered.push({ error: r.error, ...reportVerdict(r, `[${ref}] `) });
		} else {
			delivered.push(await deliverDownloads(r.result, outDir));
		}
	}
	console.log(JSON.stringify(delivered, null, 2));
	if (failed) process.exitCode = 1;
}

// ── Program ───────────────────────────────────────────────────────────────────

const program = new Command()
	.name("npx @reduck-ai/cli@latest")
	.description("Run Reduck scripts against your browser.")
	.version(VERSION);

// A hidden command runs when typed but is absent from this listing, so a reader who has not been
// told one exists has no way to find it. Naming the switch costs one line and is the difference
// between a command that is gated and one that looks like it was never built.
if (!process.env.REDUCK_EXPERIMENTAL?.trim())
	program.addHelpText(
		"after",
		"\nSome commands are experimental and hidden from this list. Set REDUCK_EXPERIMENTAL=1 to show them."
	);

program
	.command("login")
	.description("Sign in to Reduck in your browser.")
	.action(async () => login(mcpTarget(), appTarget()));

program
	.command("logout")
	.description("Sign out: revoke the saved credentials and remove them.")
	.action(async () => logout(mcpTarget()));

program
	.command("skill")
	.argument("[name]", "Doc name from the overview index; omit for the overview.")
	.description("Print Reduck skill docs to stdout. Public: you do not need to sign in.")
	.action(async (name) => {
		const res = await fetch(
			new URL(`/skill${name ? `/${encodeURIComponent(name)}` : ""}`, mcpTarget())
		);
		const body = await res.text();
		if (!res.ok) {
			let msg = body;
			try {
				msg = extractDetail(JSON.parse(body));
			} catch {
				// not the JSON envelope: the text itself is the message
			}
			console.error(`error: ${msg}`);
			process.exitCode = 1;
			return;
		}
		console.log(body);
	})
	.addHelpText(
		"after",
		`
Examples:
  $ npx @reduck-ai/cli@latest skill
  $ npx @reduck-ai/cli@latest skill authoring_scripts`
	);

const runCommand = program
	.command("run")
	.description(
		"Run one or more saved scripts on your browser, through the paired extension. Repeat --script to run several at once, each on its own browser."
	)
	.option(
		"--script <addr...>",
		"A script to run: its address ([<handle>/]<host>/<slug>) followed by its key=value args, e.g. `--script linkedin.com/get_post url=… max=5`. Bare addr = your own; a handle prefix (@user, or a project like reduck for the official scripts) = that owner's public script. Arg values are coerced to the script's type: plain `siret=913…` stays a string, pass JSON for arrays/objects (`ids=[1,2]`). Bind a file input with `file:<input>=<path>` (e.g. `file:attachment=./banner.png`). The file, up to 50 MB, is uploaded before the run, and the page gets it under the input's name, so pass the script's own name input if it has one (send_email: attachmentName). Repeat --script to run several at once, each on its own browser (see --sequential to chain them instead).",
		(val: string, prev: string[]) => [...prev, val],
		[]
	)
	.option(
		"--sequential",
		"Chain the --script list through ONE browser, in order, instead of running them at once: each script inherits the previous one's cookies, page and navigation (not its result). Stops at the first failure. Use it when a script needs the state another leaves behind (sign in, then act)."
	)
	.option(
		"--device <id>",
		"Target a specific registered device (id from `reduck api devices`) instead of auto-picking the paired extension."
	)
	.option(
		"--out <dir>",
		"Directory to deliver downloaded files into, under their real names (default: ~/Downloads)."
	)
	.option(
		"--version-id <id>",
		"Run a specific version instead of the current one (id from `reduck api scripts/<handle>/<host>/<slug>/versions`). Only for single-script runs."
	);

runCommand.action(runCmd).addHelpText(
	"after",
	`
Runs on your browser through the paired extension, or pass --device <id>
to choose a device. Prints the script's result as JSON on stdout (pipe it
to jq). Find a script with \`reduck api scripts q=<words>\`, and the inputs it
takes with \`reduck api scripts/<handle>/<host>/<slug>\`. Read the steps of a
run with \`reduck api runs/<run-id>/trace\`.
Repeat --script to run several at once, each on its own browser — stdout is then a
JSON array, one result per script, in the order given, and one failing does not stop
the others. Add --sequential to chain them through one browser instead (in order,
stopping at the first failure — the rest then report that they never ran, so the array
still has one entry per script). Exit code 0 iff every script succeeded. Set
REDUCK_APP_URL and REDUCK_MCP_URL to use another Reduck server, and run
\`npx @reduck-ai/cli@latest login\` once per server.

Examples:
  $ npx @reduck-ai/cli@latest run --script linkedin.com/get_profile_info username=williamhgates
  $ npx @reduck-ai/cli@latest run --script reduck/linkedin.com/get_post url=…   # official scripts
  $ npx @reduck-ai/cli@latest run --script news.ycombinator.com/top --device 4f3c…   # a specific device
  $ npx @reduck-ai/cli@latest run --script reduck/mail.google.com/send_email to=me@example.com subject=Hi attachmentName=banner.png file:attachment=./banner.png   # file input
  $ npx @reduck-ai/cli@latest run --script site.com/a --script site.com/b   # both at once, a browser each
  $ npx @reduck-ai/cli@latest run --sequential --script site.com/login --script site.com/scrape max=5   # chain, one browser
  $ REDUCK_APP_URL=https://app.example.com REDUCK_MCP_URL=https://mcp.example.com npx @reduck-ai/cli@latest run --script example.com/title`
);

registerScriptFilesCommands(program, {
	appTarget,
	client: appClient,
	parseAddress: parseScriptAddress
});

registerApiCommand(program, {
	appTarget,
	headers: async () => ({
		...(API_VERSION && { "Reduck-Version": API_VERSION }),
		...(await appHeaders())
	}),
	publicHeaders: () => ({ ...extraHeaders(), "User-Agent": `reduck-cli/${VERSION}` })
});

// `reduck flock …` — deploy a folder as a hosted app and operate it afterwards. It speaks to
// two hosts: the Reduck app owns the apps themselves (creating one, its releases, its secrets,
// who may open it), while the flock host owns what only it can answer for — the records, the
// corpus, and the bytes on its disk. One sign-in covers both; see resourceAuth.
registerFlockCommands(program, {
	mcpAuth: () => resourceAuth(mcpTarget()),
	appAuth: async () => ({ ...(await resourceAuth(appTarget())), ...extraHeaders() })
});

const showUpdate = checkForUpdate();

(async () => {
	try {
		await program.parseAsync();
	} catch (err) {
		console.error(`error: ${formatError(err)}`);
		process.exit(1);
	}
	await showUpdate();
})();
