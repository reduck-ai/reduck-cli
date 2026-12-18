// `api` AGAINST A LOOPBACK APP.
//
//   the arguments      fields to the query (GET, DELETE) or to a JSON body, -X, --input, -H
//   the response       indented JSON on stdout; an HTTP error on stderr, exit 1
//   a redirect         followed by hand: the credential never reaches another host
//   no path            the routes of the spec the app serves
//
// `REDUCK_API_KEY` short-circuits OAuth, so nothing here needs a credential or a network.

import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { promisify } from "node:util";
import { apiUrl, buildRequest, operationsText, parseField } from "../src/api.ts";

const exec = promisify(execFile);
const CLI = join(import.meta.dirname, "..", "src", "index.ts");

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };
type Answer = { status: number; body?: unknown; headers?: Record<string, string> };

let tmp: string;
let app: Server | undefined;
let storage: Server | undefined;
let appHost = "";
let storageHost = "";
let seen: Seen[] = [];
let storageSeen: Seen[] = [];
let routes: Record<string, Answer> = {};

async function listen(
	handler: (req: IncomingMessage, body: string) => Answer,
	log: () => Seen[]
): Promise<[Server, string]> {
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			log().push({
				method: req.method ?? "",
				url: req.url ?? "",
				headers: req.headers,
				body
			});
			const answer = handler(req, body);
			res.statusCode = answer.status;
			for (const [k, v] of Object.entries(answer.headers ?? {})) res.setHeader(k, v);
			if (answer.body === undefined) return res.end();
			if (typeof answer.body === "string") return res.end(answer.body);
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify(answer.body));
		});
	});
	await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	return [server, `http://127.0.0.1:${address.port}`];
}

before(async () => {
	tmp = mkdtempSync(join(tmpdir(), "reduck-api-"));
	[app, appHost] = await listen(
		(req) => {
			if (req.url === "/api/version") return { status: 404 };
			const path = (req.url ?? "").split("?")[0];
			return (
				routes[`${req.method} ${path}`] ?? { status: 500, body: { error: `stub: ${path}` } }
			);
		},
		() => seen
	);
	[storage, storageHost] = await listen(
		() => ({ status: 200, body: "the bytes", headers: { "content-type": "text/plain" } }),
		() => storageSeen
	);
});

beforeEach(() => {
	seen = [];
	storageSeen = [];
	routes = {};
});

after(() => {
	app?.close();
	storage?.close();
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
				REDUCK_APP_URL: appHost
			}
		});
		return { code: 0, stdout: out.stdout, stderr: out.stderr };
	} catch (e) {
		const failed = e as { code?: number; stdout?: string; stderr?: string };
		return { code: failed.code ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
	}
};

const calls = () => seen.filter((s) => s.url !== "/api/version");

test("a field is a string, or JSON after :=", () => {
	assert.deepEqual(parseField("name=a=b"), ["name", "a=b"]);
	assert.deepEqual(parseField("limit:=5"), ["limit", 5]);
	assert.deepEqual(parseField('tags:=["a"]'), ["tags", ["a"]]);
	assert.throws(() => parseField("limit:=five"), /not valid JSON/);
	assert.throws(() => parseField("=x"), /key=value/);
});

test("the fields of a GET go to the query, those of a PATCH to a JSON body", () => {
	const read = () => "";
	assert.deepEqual(buildRequest("runs", ["limit:=5", "status=failed"], {}, read), {
		method: "GET",
		path: "/api/runs?limit=5&status=failed",
		headers: {},
		body: undefined
	});
	assert.deepEqual(buildRequest("/api/devices/d1", ["name=Laptop"], { method: "patch" }, read), {
		method: "PATCH",
		path: "/api/devices/d1",
		headers: { "Content-Type": "application/json" },
		body: '{"name":"Laptop"}'
	});
});

test("--input makes a POST, and refuses fields beside it", () => {
	const req = buildRequest("connectors/profiles", [], { input: "p.json" }, () => '{"a":1}');
	assert.equal(req.method, "POST");
	assert.equal(req.body, '{"a":1}');
	assert.throws(() => buildRequest("x", ["a=1"], { input: "p.json" }, () => ""), /not both/);
});

test("a URL is refused: the credential goes to the Reduck server only", () => {
	assert.throws(() => buildRequest("https://example.com/api/me", [], {}, () => ""), /not a URL/);
});

test("a path that resolves to another host is refused", async () => {
	assert.throws(
		() => apiUrl("https://reduck.ai", "//evil.example/api/me"),
		/path of the REST API/
	);
	assert.throws(
		() => apiUrl("https://reduck.ai", "/\\evil.example/api/me"),
		/path of the REST API/
	);
	assert.equal(apiUrl("https://reduck.ai", "/api/me").href, "https://reduck.ai/api/me");
	const out = await reduck("api", `//127.0.0.1:1/api/me`);
	assert.equal(out.code, 1);
	assert.match(out.stderr, /path of the REST API/);
	assert.equal(calls().length, 0);
});

test("a GET prints the JSON response, with the credential and the API version", async () => {
	routes["GET /api/runs"] = { status: 200, body: { data: [{ id: "r1" }] } };
	const out = await reduck("api", "runs", "page_size:=5");

	assert.equal(out.code, 0, out.stderr);
	assert.equal(out.stdout, `${JSON.stringify({ data: [{ id: "r1" }] }, null, 2)}\n`);
	const [call] = calls();
	assert.equal(call.url, "/api/runs?page_size=5");
	assert.equal(call.headers["x-api-key"], "reduck_test");
	assert.match(String(call.headers["reduck-version"]), /^\d{4}-\d{2}-\d{2}$/);
	assert.match(String(call.headers["user-agent"]), /^reduck-cli\//);
});

test("-X, fields and -H make the request", async () => {
	routes["PATCH /api/devices/d1"] = { status: 200, body: { id: "d1", name: "Laptop" } };
	const out = await reduck(
		"api",
		"-X",
		"PATCH",
		"devices/d1",
		"name=Laptop",
		"-H",
		"Reduck-Version: 2026-01-01"
	);

	assert.equal(out.code, 0, out.stderr);
	const [call] = calls();
	assert.equal(call.method, "PATCH");
	assert.deepEqual(JSON.parse(call.body), { name: "Laptop" });
	assert.equal(call.headers["reduck-version"], "2026-01-01");
});

test("--input sends the file as the body of a POST", async () => {
	const file = join(tmp, "profile.json");
	writeFileSync(file, '{"name":"shop"}');
	routes["POST /api/connectors/profiles"] = { status: 201, body: { id: "p1" } };
	const out = await reduck("api", "connectors/profiles", "--input", file);

	assert.equal(out.code, 0, out.stderr);
	const [call] = calls();
	assert.equal(call.method, "POST");
	assert.equal(call.body, '{"name":"shop"}');
	assert.equal(call.headers["content-type"], "application/json");
});

test("an HTTP error goes to stderr with its status, and exits 1", async () => {
	routes["GET /api/runs/nope"] = { status: 404, body: { error: "Run not found." } };
	const out = await reduck("api", "runs/nope");

	assert.equal(out.code, 1);
	assert.equal(out.stdout, "");
	assert.equal(out.stderr, "error: Run not found. (HTTP 404 on GET /api/runs/nope)\n");
});

test("a 401 says how to sign in", async () => {
	routes["GET /api/me"] = {
		status: 401,
		body: { code: "unauthenticated", error: "invalid_token" }
	};
	const out = await reduck("api", "me");

	assert.equal(out.code, 1);
	assert.match(out.stderr, /^error: not authenticated: run `npx @reduck-ai\/cli@latest login`/);
	assert.match(out.stderr, /\(HTTP 401 on GET \/api\/me\)\n$/);
});

test("a refused field is named in the error", async () => {
	routes["GET /api/runs"] = {
		status: 400,
		body: { error: "Invalid request", variables: { status: ["Invalid option"] } }
	};
	const out = await reduck("api", "runs", "status=failed");

	assert.equal(out.code, 1);
	assert.equal(
		out.stderr,
		"error: Invalid request (status: Invalid option) (HTTP 400 on GET /api/runs?status=failed)\n"
	);
});

test("a redirect to another host is followed without the credential", async () => {
	routes["GET /api/runs/r1/trace"] = {
		status: 302,
		headers: { location: `${storageHost}/presigned?sig=1` }
	};
	const out = await reduck("api", "runs/r1/trace");

	assert.equal(out.code, 0, out.stderr);
	assert.equal(out.stdout, "the bytes");
	assert.equal(storageSeen.length, 1);
	assert.equal(storageSeen[0].headers["x-api-key"], undefined);
});

test("with no path, it lists the routes of the spec, without a sign-in", async () => {
	routes["GET /api/openapi.json"] = {
		status: 200,
		body: {
			paths: {
				"/api/me": { get: { summary: "Get the current user" } },
				"/api/runs/{run_id}": {
					parameters: [],
					get: { summary: "Get a run" },
					delete: { summary: "Delete a run", deprecated: true }
				}
			}
		}
	};
	const out = await reduck("api");

	assert.equal(out.code, 0, out.stderr);
	assert.equal(
		out.stdout,
		[
			"GET    /api/me             Get the current user",
			"GET    /api/runs/{run_id}  Get a run",
			"DELETE /api/runs/{run_id}  Delete a run (deprecated)",
			""
		].join("\n")
	);
	assert.equal(calls()[0].headers["x-api-key"], undefined);
});

test("operationsText skips what is not an operation", () => {
	assert.equal(
		operationsText({ paths: { "/a": { summary: "x", get: { summary: "A" } } } }),
		"GET    /a  A"
	);
});
