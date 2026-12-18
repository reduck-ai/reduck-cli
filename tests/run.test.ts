// `reduck run` AGAINST THE APP'S RUN ROUTES.
//
// The contract pinned here is what a person sees and what the app receives:
//
//   one script            POST /api/scripts/@me/<host>/<slug>/runs, on the user's own browser
//                         (`browser: "device"`, or `device_id` with --device), the result on
//                         stdout and the run id on stderr
//   a file input          POST /api/runs/files, then a PUT of the bytes with ONLY the headers the
//                         app gave (no credential goes to the storage host), then the run names
//                         the file by its id
//   a run past the wait   read again with GET /api/runs/<id> until it ends
//   several scripts       POST /api/runs, one outcome per script in the order given, exit 1 when
//                         one failed, a skipped step reported as never run
//   a refusal             the app's sentence, the official address when the script had no owner,
//                         and no run
//
// One loopback server plays the app and the storage. `REDUCK_API_KEY` short-circuits OAuth
// (`resourceAuth` in index.ts), so nothing here needs a credential or a network. Driven from
// `src/` through tsx, so a stale `dist/` cannot answer.

import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import {
	batchOutcomes,
	batchOver,
	mimeFor,
	refusalText,
	SKIPPED_AFTER_FAILURE,
	type RunRow
} from "../src/runs.ts";

const exec = promisify(execFile);
const CLI = join(import.meta.dirname, "..", "src", "index.ts");

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const BATCH_ID = "22222222-2222-4222-8222-222222222222";
const FILE_ID = "33333333-3333-4333-8333-333333333333";

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };

let tmp: string;
let host = "";
let server: Server | undefined;
let seen: Seen[] = [];
// The app's answer per route, set per test. A function gets the request's count on that route.
let routes: Record<
	string,
	(n: number, req: Seen) => { status: number; body?: unknown; headers?: Record<string, string> }
> = {};

const run = (over: Partial<RunRow> & Record<string, unknown> = {}) => ({
	id: RUN_ID,
	status: "success",
	result: { result: { title: "Example Domain" } },
	error_type: null,
	external_message: null,
	finished_at: "2026-12-14T10:00:00.000Z",
	...over
});

before(async () => {
	tmp = mkdtempSync(join(tmpdir(), "reduck-run-"));
	writeFileSync(join(tmp, "banner.png"), Buffer.from("not really a png"));
	const counts: Record<string, number> = {};
	server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const url = req.url ?? "";
			const call: Seen = {
				method: req.method ?? "",
				url,
				headers: req.headers,
				body: Buffer.concat(chunks).toString("utf8")
			};
			// The update check is not this test's subject.
			if (url === "/api/version") {
				res.statusCode = 404;
				res.end();
				return;
			}
			seen.push(call);
			const key = `${call.method} ${url}`;
			counts[key] = (counts[key] ?? 0) + 1;
			const answer = routes[key]?.(counts[key], call) ?? {
				status: 500,
				body: { error: `stub: ${key} is not this test's subject` }
			};
			res.statusCode = answer.status;
			for (const [k, v] of Object.entries(answer.headers ?? {})) res.setHeader(k, v);
			if (answer.body === undefined) {
				res.end();
				return;
			}
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify(answer.body));
		});
	});
	await new Promise<void>((ready) => server?.listen(0, "127.0.0.1", ready));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	host = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
	seen = [];
	routes = {};
});

after(() => {
	server?.close();
	rmSync(tmp, { recursive: true, force: true });
});

// The command, as a person runs it; resolves with what it printed whether it succeeded or not.
const reduck = async (...args: string[]) => {
	try {
		const out = await exec(process.execPath, ["--import", "tsx", CLI, "run", ...args], {
			env: {
				...process.env,
				HOME: tmp,
				REDUCK_CONFIG: join(tmp, "config.json"),
				REDUCK_API_KEY: "reduck_test",
				REDUCK_APP_URL: host
			}
		});
		return { code: 0, stdout: out.stdout, stderr: out.stderr };
	} catch (e) {
		const failed = e as { code?: number; stdout?: string; stderr?: string };
		return { code: failed.code ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
	}
};

const json = (call: Seen | undefined) => JSON.parse(call?.body ?? "null");

test("one script runs on the user's own browser, and prints its result", async () => {
	routes["POST /api/scripts/%40me/example.com/title/runs"] = () => ({ status: 201, body: run() });
	const out = await reduck("--script", "example.com/title", "lang=fr");

	assert.equal(out.code, 0, out.stderr);
	assert.deepEqual(JSON.parse(out.stdout), { title: "Example Domain" });
	assert.match(out.stderr, new RegExp(`run_id: ${RUN_ID}`));
	const sent = seen.find((c) => c.method === "POST");
	assert.deepEqual(json(sent), {
		args: { lang: "fr" },
		browser: "device",
		wait_seconds: 55
	});
	// The app labels the run as the CLI's by this prefix.
	assert.match(String(sent?.headers["user-agent"]), /^reduck-cli\//);
	assert.equal(sent?.headers["x-api-key"], "reduck_test");
});

test("--device names the device, and no browser", async () => {
	const device = "44444444-4444-4444-8444-444444444444";
	routes["POST /api/scripts/reduck/example.com/title/runs"] = () => ({
		status: 201,
		body: run()
	});
	const out = await reduck("--script", "reduck/example.com/title", "--device", device);

	assert.equal(out.code, 0, out.stderr);
	const body = json(seen.find((c) => c.method === "POST"));
	assert.equal(body.device_id, device);
	assert.equal(body.browser, undefined);
});

test("a file input is uploaded first, with no credential, and the run names it by its id", async () => {
	routes["POST /api/runs/files"] = () => ({
		status: 201,
		body: {
			file_id: FILE_ID,
			upload_url: `${host}/upload/${FILE_ID}`,
			upload_headers: { "Content-Type": "image/png", "Content-Length": "16" },
			expires_at: "2026-12-14T11:00:00.000Z"
		}
	});
	routes[`PUT /upload/${FILE_ID}`] = () => ({ status: 200 });
	routes["POST /api/scripts/%40me/mail.google.com/send_email/runs"] = () => ({
		status: 201,
		body: run({ result: { result: { sent: true } } })
	});
	const out = await reduck(
		"--script",
		"mail.google.com/send_email",
		"attachmentName=banner.png",
		`file:attachment=${join(tmp, "banner.png")}`
	);

	assert.equal(out.code, 0, out.stderr);
	assert.deepEqual(
		seen.map((c) => `${c.method} ${c.url}`),
		[
			"POST /api/runs/files",
			`PUT /upload/${FILE_ID}`,
			"POST /api/scripts/%40me/mail.google.com/send_email/runs"
		]
	);
	assert.deepEqual(json(seen[0]), { name: "banner.png", size: 16, mime: "image/png" });
	const upload = seen[1];
	assert.equal(upload.body, "not really a png");
	assert.equal(upload.headers["content-type"], "image/png");
	assert.equal(upload.headers["x-api-key"], undefined);
	assert.equal(upload.headers.authorization, undefined);
	assert.deepEqual(json(seen[2]).files, { attachment: { file_id: FILE_ID } });
});

test("a missing file stops the command before any request", async () => {
	const missing = join(tmp, "nope.png");
	const out = await reduck(
		"--script",
		"mail.google.com/send_email",
		`file:attachment=${missing}`
	);

	assert.notEqual(out.code, 0);
	assert.ok(out.stderr.includes(`no such file: ${missing}`), out.stderr);
	assert.deepEqual(seen, []);
});

test("a run that outlives the wait is read again until it ends", async () => {
	routes["POST /api/scripts/%40me/example.com/slow/runs"] = () => ({
		status: 201,
		body: run({ status: "queued", result: null, finished_at: null }),
		headers: { "retry-after": "1" }
	});
	routes[`GET /api/runs/${RUN_ID}`] = (n) => ({
		status: 200,
		body:
			n === 1
				? run({ status: "running", result: null, finished_at: null })
				: run({ result: { result: { done: true } } })
	});
	const out = await reduck("--script", "example.com/slow");

	assert.equal(out.code, 0, out.stderr);
	assert.deepEqual(JSON.parse(out.stdout), { done: true });
	assert.match(out.stderr, new RegExp(`queued… \\(run_id: ${RUN_ID}\\)`));
	assert.match(out.stderr, new RegExp(`running… \\(run_id: ${RUN_ID}\\)`));
});

test("several scripts: one outcome each, in order, with the verdict of the one that failed", async () => {
	const second = "55555555-5555-4555-8555-555555555555";
	routes["POST /api/runs"] = () => ({
		status: 201,
		body: {
			batch_id: BATCH_ID,
			// Out of order on purpose: the outcomes follow the scripts, not the answer.
			runs: [
				run({
					id: second,
					batch_index: 2,
					status: "cancelled",
					result: { error: SKIPPED_AFTER_FAILURE }
				}),
				run({
					batch_index: 1,
					status: "error",
					result: { error: "selector not found" },
					error_type: "site_error",
					external_message: "The site changed: retry later."
				})
			]
		}
	});
	const out = await reduck(
		"--sequential",
		"--script",
		"site.com/login",
		"--script",
		"site.com/scrape",
		"max=5"
	);

	assert.equal(out.code, 1);
	assert.deepEqual(JSON.parse(out.stdout), [
		{
			error: "selector not found",
			errorType: "site_error",
			externalMessage: "The site changed: retry later."
		},
		{ error: SKIPPED_AFTER_FAILURE }
	]);
	assert.match(out.stderr, new RegExp(`run_id\\[site.com/login\\]: ${RUN_ID}`));
	assert.match(out.stderr, new RegExp(`run_id\\[site.com/scrape\\]: ${second}`));
	const body = json(seen[0]);
	assert.equal(body.sequential, true);
	assert.deepEqual(
		body.scripts.map((s: { handle: string; slug: string }) => `${s.handle}/${s.slug}`),
		["@me/login", "@me/scrape"]
	);
});

test("a refusal prints the app's sentence, and the official address for a script with no owner", async () => {
	routes["POST /api/scripts/%40me/linkedin.com/get_post/runs"] = () => ({
		status: 404,
		body: {
			error: "Script not found",
			code: "script_not_found",
			script: { handle: "@me", host: "linkedin.com", slug: "get_post" }
		}
	});
	const out = await reduck("--script", "linkedin.com/get_post");

	assert.equal(out.code, 1);
	assert.match(
		out.stderr,
		/error: Script not found\. If it is an official script, run reduck\/linkedin\.com\/get_post/
	);
	assert.equal(out.stdout, "");
});

test("a batch is over once each script has ended, or a sequential one has failed", () => {
	const done = run() as RunRow;
	const going = run({ status: "running", finished_at: null }) as RunRow;
	const failed = run({ status: "error", result: { error: "boom" } }) as RunRow;
	assert.equal(batchOver([done, done], 2), true);
	assert.equal(batchOver([done, going], 2), false);
	// A sequential batch between two steps: the next run does not exist yet.
	assert.equal(batchOver([done], 2), false);
	assert.equal(batchOver([failed], 2), true);
	assert.deepEqual(batchOutcomes([failed], 2)[1], { error: SKIPPED_AFTER_FAILURE });
});

test("the refusal of a field names the field", () => {
	assert.equal(
		refusalText(
			{ error: "Invalid request", variables: { "scripts.0.slug": ["Invalid string"] } },
			400,
			"reduck.ai"
		),
		"Invalid request (scripts.0.slug: Invalid string)"
	);
	assert.equal(refusalText(undefined, 502, "reduck.ai"), "reduck.ai answered 502 to the run");
});

test("a file's media type comes from its extension", () => {
	assert.equal(mimeFor("./a/Report.PDF"), "application/pdf");
	assert.equal(mimeFor("notes"), "application/octet-stream");
});
