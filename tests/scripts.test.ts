// `list`, `read` AND `whoami` AGAINST THE APP'S ROUTES.
//
// Each prints what the MCP's list_scripts, read_script and whoami printed, read from the app:
//
//   list       GET /api/scripts (no handle) or /api/scripts/<handle>, one line per script
//   read       GET /api/scripts/<handle>/<host>/<slug> and its browser-stats, the contract as YAML
//   whoami     GET /api/me, with the usage of the period
//   a refusal  on stderr, exit 1, with the way out when there is one
//
// One loopback server plays the app. `REDUCK_API_KEY` short-circuits OAuth, so nothing here needs a
// credential or a network. Driven from `src/` through tsx, so a stale `dist/` cannot answer.

import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const CLI = join(import.meta.dirname, "..", "src", "index.ts");

let tmp: string;
let host = "";
let server: Server | undefined;
let seen: string[] = [];
let routes: Record<string, { status: number; body: unknown }> = {};

const script = (over: Record<string, unknown> = {}) => ({
	id: "66666666-6666-4666-8666-666666666666",
	host: "example.com",
	slug: "title",
	name: "Page title",
	description: "Reads the title of a page",
	visibility: "public",
	archived_at: null,
	updated_at: "2026-12-01T10:00:00.000Z",
	author: { handle: "reduck" },
	current_version: {
		id: "77777777-7777-4777-8777-777777777777",
		logged_in: false,
		side_effects: "none",
		input_schema: { type: "object", properties: { url: { type: "string" } } },
		output_schema: { type: "object", properties: { title: { type: "string" } } },
		note: null,
		content: "return await page.title();"
	},
	...over
});

before(async () => {
	tmp = mkdtempSync(join(tmpdir(), "reduck-scripts-"));
	server = createServer((req, res) => {
		const url = req.url ?? "";
		if (url === "/api/version") {
			res.statusCode = 404;
			res.end();
			return;
		}
		seen.push(`${req.method} ${url}`);
		const path = url.split("?")[0];
		const answer = routes[`${req.method} ${path}`] ?? {
			status: 500,
			body: { error: `stub: ${path} is not this test's subject` }
		};
		res.statusCode = answer.status;
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify(answer.body));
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

const reduck = async (...args: string[]) => {
	try {
		const out = await exec(process.execPath, ["--import", "tsx", CLI, ...args], {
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

test("list with no handle searches everything, one line per script", async () => {
	routes["GET /api/scripts"] = {
		status: 200,
		body: {
			data: [
				script(),
				script({
					slug: "send",
					author: { handle: "@me" },
					description: "Sends a form",
					current_version: { ...script().current_version, side_effects: "write" }
				}),
				script({ slug: "old", description: "Nobody said", current_version: null })
			],
			has_next_page: true,
			total_count: 61
		}
	};
	const out = await reduck("list", "-q", "title");

	assert.equal(out.code, 0, out.stderr);
	assert.equal(
		out.stdout,
		[
			"reduck/example.com/title [none] — Reads the title of a page",
			"@me/example.com/send [write] — Sends a form",
			"reduck/example.com/old — Nobody said",
			"",
			"…+more (page 1/3) — tighten the query or pass page=1",
			"",
			"61 results total",
			""
		].join("\n")
	);
	const query = new URLSearchParams(seen[0].split("?")[1]);
	assert.equal(query.get("q"), "title");
	assert.equal(query.get("archived"), "false");
	assert.equal(query.get("page_size"), "30");
});

test("list with a handle lists that owner's scripts", async () => {
	routes["GET /api/scripts/reduck"] = {
		status: 200,
		body: { data: [], has_next_page: false, total_count: 0 }
	};
	const out = await reduck("list", "reduck", "--archived", "only");

	assert.equal(out.code, 0, out.stderr);
	assert.equal(out.stdout, "(empty)\n");
	assert.equal(new URLSearchParams(seen[0].split("?")[1]).get("archived"), "true");
});

test("read prints the contract as YAML, the success rates, and the code when asked", async () => {
	routes["GET /api/scripts/reduck/example.com/title"] = { status: 200, body: script() };
	routes["GET /api/scripts/reduck/example.com/title/browser-stats"] = {
		status: 200,
		body: {
			version_id: script().current_version.id,
			data: [
				{ browser: "device", region: null, country: null, total: 4, success: 3 },
				{ browser: "cloud", region: "eu-central-1", country: "", total: 2, success: 2 }
			]
		}
	};
	const out = await reduck("read", "reduck/example.com/title", "--code");

	assert.equal(out.code, 0, out.stderr);
	assert.match(out.stdout, /^name: Page title\n/);
	assert.match(out.stdout, /\nloggedIn: false\nsideEffects: none\nupdatedAt: /);
	assert.match(out.stdout, /\ninput:\n {2}type: object\n/);
	assert.ok(
		out.stdout.includes(
			"Success rate of different browser setups:\n  device  3/4  75%\n  cloud eu-central-1  2/2  100%"
		),
		out.stdout
	);
	assert.ok(out.stdout.trimEnd().endsWith("return await page.title();"), out.stdout);
});

test("read of an own script that is not there names the official address", async () => {
	routes["GET /api/scripts/%40me/example.com/title"] = {
		status: 404,
		body: { error: "Script not found" }
	};
	const out = await reduck("read", "example.com/title");

	assert.equal(out.code, 1);
	assert.equal(out.stdout, "");
	assert.match(
		out.stderr,
		/error: script @me\/example\.com\/title not found: read reduck\/example\.com\/title if it is an official script/
	);
});

test("whoami prints the account, the scopes, the usage and the projects", async () => {
	routes["GET /api/me"] = {
		status: 200,
		body: {
			id: "u1",
			handle: "@ada",
			name: "Ada",
			email: "ada@example.com",
			role: "user",
			developer_mode: false,
			experimental_features: [],
			credential: { kind: "api_key", id: "k1", name: "laptop" },
			projects: [{ handle: "acme", name: "Acme", role: "owner" }],
			usage: {
				period_end: "2026-12-31T00:00:00.000Z",
				runs: { used: 12, limit: 100 },
				browser_minutes: { used: 60.25, limit: 60 },
				proxy_mb: { used: 0, limit: 0 }
			}
		}
	};
	const out = await reduck("whoami");

	assert.equal(out.code, 0, out.stderr);
	assert.equal(
		out.stdout,
		[
			"@ada — Ada <ada@example.com>",
			"scopes: (none)",
			"usage: runs 12/100 · cloud browser 60.2/60 min (over) · residential proxy not included · resets 2026-12-31",
			"projects:",
			"  acme (owner)",
			""
		].join("\n")
	);
});
