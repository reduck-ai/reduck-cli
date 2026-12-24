// `reduck pull` AND `reduck push` AGAINST THE APP'S SCRIPT ROUTES.
//
// One loopback server holds a script and its shared code the way the app does: a new version is a
// draft, only a draft can be patched, and shared code trims its text. The rules pinned here are
// those of the files: what a pull writes, what it must never replace, and which folder or file a
// push saves as what.

import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const CLI = join(import.meta.dirname, "..", "src", "index.ts");
const BASE = "/api/scripts/@me/example.com/title";
const OWNED = "/api/scripts/@tester/example.com/title";
const LIB = "/api/scripts/@tester/example.com/lib";

type Version = Record<string, unknown> & {
	id: string;
	version_number: number;
	draft: boolean;
	content: string;
};
type Lib = { version_number: number; content: string; note: null; latest?: boolean };

let server: Server;
let host = "";
let tmp = "";
let dir = "";
let versions: Version[] = [];
let live = "";
let libs: Lib[] = [];
let liveLib = 0;
let readOnly = false;
// The app serves the next write, and its answer never arrives.
let loseAnswer = false;
let writes: { method: string; url: string; body: Record<string, unknown> }[] = [];

const version = (n: number, over: Partial<Version> = {}): Version => ({
	id: `id-${n}`,
	version_number: n,
	parent_version_id: n > 1 ? `id-${n - 1}` : null,
	draft: false,
	language: "typescript",
	content: `import { f } from "lib:example.com";\nexport default async () => f(${n});`,
	input_schema: { type: "object", properties: {} },
	output_schema: { type: "object" },
	logged_in: false,
	side_effects: "none",
	libraries: ["example.com"],
	note: `note ${n}`,
	...over
});

before(async () => {
	tmp = mkdtempSync(join(tmpdir(), "reduck-files-"));
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const url = new URL(req.url ?? "", "http://x");
			const path = decodeURIComponent(url.pathname);
			const text = Buffer.concat(chunks).toString();
			const body = text ? JSON.parse(text) : {};
			const method = req.method ?? "";
			if (method !== "GET") writes.push({ method, url: path, body });
			const send = (status: number, value: unknown) => {
				if (loseAnswer && method !== "GET") {
					loseAnswer = false;
					req.socket.destroy();
					return;
				}
				res.writeHead(status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(value));
			};
			const find = (id: string) => versions.find((v) => v.id === id);
			const id = path.split("/versions/")[1];
			if (path === BASE)
				return send(200, {
					host: "example.com",
					slug: "title",
					author: { handle: "@tester" },
					current_version: find(live) ?? null
				});
			if (path === `${OWNED}/versions` && method === "GET") {
				const draft = url.searchParams.get("draft");
				const data = versions.filter((v) => draft === null || String(v.draft) === draft);
				return send(200, { data, has_next_page: false, total_count: data.length });
			}
			if (path === `${OWNED}/versions`) {
				if (readOnly) return send(404, { error: "Script not found" });
				const n = Math.max(...versions.map((v) => v.version_number)) + 1;
				versions.push(version(n, { ...body, draft: true }));
				return send(201, { ...versions.at(-1), diff: { fields: {} } });
			}
			if (path.startsWith(`${OWNED}/versions/`)) {
				const found = find(id);
				if (!found) return send(404, { error: "Version not found" });
				if (method === "PATCH") Object.assign(found, body);
				return send(200, { ...found, diff: { fields: {} } });
			}
			if (path === LIB) {
				const latest_version = libs.find((l) => l.version_number === liveLib);
				return latest_version
					? send(200, { host: "example.com", latest_version, dependents: [] })
					: send(404, { error: "Lib not found" });
			}
			if (path === `${LIB}/versions` && method === "GET") {
				const data = libs.map((l) => ({ ...l, latest: l.version_number === liveLib }));
				return send(200, { data: data.reverse(), has_next_page: false, total_count: 1 });
			}
			if (path === `${LIB}/versions`) {
				if (libs.at(-1)?.content === body.content.trim())
					return send(409, { error: "No changes", code: "no_changes" });
				if (body.content.includes("BROKEN"))
					return send(422, { error: "line 1: BROKEN", code: "type_errors" });
				libs.push({
					version_number: libs.length + 1,
					content: body.content.trim(),
					note: null
				});
				return send(201, { ...libs.at(-1), latest: false, warnings: ["g: not used"] });
			}
			send(404, { error: `no route ${method} ${path}` });
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const address = server.address();
	host = `http://127.0.0.1:${typeof address === "object" ? address?.port : ""}`;
});

after(() => {
	server.close();
	rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
	versions = [version(1), version(2), version(3, { draft: true })];
	live = "id-2";
	libs = [{ version_number: 1, content: "export const f = (n: number) => n;", note: null }];
	liveLib = 1;
	readOnly = false;
	loseAnswer = false;
	writes = [];
	dir = mkdtempSync(join(tmp, "case-"));
});

async function cli(...args: string[]) {
	const env = {
		...process.env,
		REDUCK_API_KEY: "key",
		REDUCK_APP_URL: host,
		REDUCK_CONFIG: join(tmp, "config.json"),
		CI: "1"
	};
	const tsx = import.meta.resolve("tsx");
	return exec(process.execPath, ["--import", tsx, CLI, ...args], { env, cwd: dir }).then(
		({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
		(e: { code: number; stdout: string; stderr: string }) => e
	);
}

const root = () => join(dir, "@tester/example.com/title");
const file = (path: string) => join(root(), path);
const read = (path: string) => readFileSync(file(path), "utf8");
const edit = (path: string, from: string, to: string) =>
	writeFileSync(file(path), read(path).replace(from, to));
const pull = (...args: string[]) => cli("pull", "example.com/title", ...args);
const push = (...args: string[]) => cli("push", root(), ...args);

test("pull writes the live version, each draft and their shared code, at the script's address", async () => {
	const { code, stdout } = await pull();
	assert.equal(code, 0);
	assert.equal(read("current/code.ts"), versions[1].content);
	assert.equal(read("v3/code.ts"), versions[2].content);
	assert.equal(read("libs/example.com.ts"), libs[0].content);
	assert.deepEqual(JSON.parse(read("current/version.json")), {
		version: 2,
		version_id: "id-2",
		parent_version_id: "id-1",
		logged_in: false,
		side_effects: "none"
	});
	assert.ok(!existsSync(file("history")));
	assert.match(stdout, /current: live version, v2/);
	assert.match(stdout, /v3: draft v3/);

	await pull("--history");
	assert.equal(read("history/v1/code.ts"), versions[0].content);
	assert.ok(!existsSync(file("history/v2")));
});

test("pull refuses a script whose code Reduck withholds, and writes nothing", async () => {
	const { content: _, ...withheld } = versions[1];
	versions[1] = withheld as Version;
	const { code, stderr } = await pull();
	assert.equal(code, 1);
	assert.match(stderr, /only the members/);
	assert.ok(!existsSync(root()));
});

test("push saves a draft in place, a copy as a new draft, and nothing the second time", async () => {
	await pull();
	edit("v3/code.ts", "f(3)", "f(33)");
	cpSync(file("current"), file("fix"), { recursive: true });
	edit("fix/code.ts", "f(2)", "f(22)");
	const { code, stdout } = await push("--note", "why");
	assert.equal(code, 0);
	assert.match(stdout, /v3: saved as draft v3, version_id id-3/);
	assert.match(stdout, /fix: saved as draft v4, version_id id-4/);
	const post = writes.find((w) => w.method === "POST");
	assert.equal(post?.body.parent_version_id, "id-2");
	assert.equal(post?.body.note, "why");
	assert.match(versions[2].content, /f\(33\)/);

	writes = [];
	assert.match((await push()).stdout, /Nothing changed/);
	assert.deepEqual(writes, []);

	// A new folder keeps its name, and saves in place from then on.
	assert.match((await pull()).stdout, /fix: draft v4/);
	assert.ok(!existsSync(file("v4")));
	edit("fix/code.ts", "f(22)", "f(222)");
	assert.match((await push()).stdout, /fix: saved as draft v4/);
});

test("a copy of a draft is a change to the version that the draft changes", async () => {
	await pull();
	cpSync(file("v3"), file("other"), { recursive: true });
	assert.match((await push()).stdout, /other: NOT saved. It is the same as v3/);
	edit("other/code.ts", "f(3)", "f(4)");
	await push();
	assert.equal(writes[0].body.parent_version_id, "id-2");
	assert.equal(writes[0].body.note, "Made from v3");
});

test("a file indented again, or keys in another order, is no change", async () => {
	await pull();
	writeFileSync(file("v3/input.json"), '{"properties":{},"type":"object"}');
	assert.match((await push()).stdout, /Nothing changed/);
});

test("push refuses the live version, a bad folder and a bad name, and saves the others", async () => {
	await pull();
	edit("current/code.ts", "f(2)", "f(0)");
	for (const name of ["ok", "broken", "partial", "v9"])
		cpSync(file("v3"), file(name), { recursive: true });
	edit("ok/code.ts", "f(3)", "f(4)");
	writeFileSync(file("broken/input.json"), "{");
	rmSync(file("partial/output.json"));
	edit("v9/code.ts", "f(3)", "f(9)");
	const { code, stdout } = await push();
	assert.equal(code, 1);
	assert.match(stdout, /current: NOT saved. The live version never changes/);
	assert.match(stdout, /broken: NOT saved. input.json is not valid JSON/);
	assert.match(stdout, /partial: NOT saved. It has no output.json/);
	assert.match(stdout, /v9: NOT saved. Give the folder a name/);
	assert.match(stdout, /ok: saved as draft v4/);
	assert.equal(writes.length, 1);
});

test("a draft changed by someone else is not overwritten, and the advice leads out", async () => {
	await pull();
	edit("v3/code.ts", "f(3)", "f(33)");
	versions[2].content = "theirs";
	const refused = await push();
	assert.equal(refused.code, 1);
	assert.match(refused.stdout, /Someone changed this draft/);
	assert.deepEqual(writes, []);

	renameSync(file("v3"), file("mine"));
	assert.equal((await pull()).code, 0);
	assert.equal(read("v3/code.ts"), "theirs");
	assert.match((await push()).stdout, /mine: saved as draft v4/);
});

test("a promoted draft moves to current at the next pull, and its folder no longer saves", async () => {
	await pull();
	versions[2].draft = false;
	live = "id-3";
	edit("v3/code.ts", "f(3)", "f(33)");
	assert.match((await push()).stdout, /v3: NOT saved. This version is promoted/);
	edit("v3/code.ts", "f(33)", "f(3)");
	await pull();
	assert.equal(read("current/code.ts"), versions[2].content);
	assert.ok(!existsSync(file("v3")));
});

test("pull never replaces a change that is not pushed", async () => {
	await pull();
	edit("v3/code.ts", "f(3)", "f(33)");
	edit("libs/example.com.ts", "=> n", "=> n + 1");
	const { code, stderr } = await pull();
	assert.equal(code, 1);
	assert.match(stderr, /v3, libs\/example\.com\.ts/);
	assert.match(read("v3/code.ts"), /f\(33\)/);
	rmSync(file("v3"), { recursive: true });
	rmSync(file("libs/example.com.ts"));
	assert.equal((await pull()).code, 0);
	assert.match(read("v3/code.ts"), /f\(3\)/);
});

test("shared code is pushed as its next version, and kept until it is live", async () => {
	await pull();
	writeFileSync(file("libs/example.com.ts"), "export const f = (n: number) => n + 1;\n");
	const { code, stdout } = await push();
	assert.equal(code, 0);
	assert.match(stdout, /saved as v2, not live until you promote it\n {2}g: not used/);
	assert.match((await push()).stdout, /Nothing changed/);
	assert.match((await pull()).stdout, /shared code v2, not live \(v1 is\)/);
	assert.match(read("libs/example.com.ts"), /n \+ 1/);

	liveLib = 2;
	edit("libs/example.com.ts", "+ 1", "+ 2");
	assert.match((await push()).stdout, /saved as v3/);
});

test("shared code made from a version that is no longer live is refused, and so is one Reduck refuses", async () => {
	await pull();
	edit("libs/example.com.ts", "=> n", "=> BROKEN");
	assert.match((await push()).stdout, /libs\/example\.com\.ts: NOT saved. line 1: BROKEN/);

	libs.push({ version_number: 2, content: "theirs", note: null });
	liveLib = 2;
	edit("libs/example.com.ts", "BROKEN", "0");
	const { code, stdout } = await push();
	assert.equal(code, 1);
	assert.match(stdout, /Reduck has v2 of this shared code/);
	assert.equal(libs.length, 2);
});

test("a folder is pushed only to the server it came from", async () => {
	await pull();
	edit(".reduck.json", host, "https://other.example");
	assert.match((await push()).stderr, /pulled from https:\/\/other\.example/);
	assert.match((await pull()).stderr, /give another folder with --out/);
	assert.match((await cli("push")).stderr, /holds no pulled script/);
});

test("a script that the account can only read is pulled, and its push says so", async () => {
	readOnly = true;
	await pull();
	cpSync(file("current"), file("fix"), { recursive: true });
	edit("fix/code.ts", "f(2)", "f(22)");
	const { code, stdout } = await push();
	assert.equal(code, 1);
	assert.match(stdout, /fix: NOT saved. .* you cannot change it/);
});

test("a draft deleted on Reduck is saved again under another name, from the same parent", async () => {
	await pull();
	edit("v3/code.ts", "f(3)", "f(33)");
	versions = versions.filter((v) => v.id !== "id-3");
	assert.match((await push()).stdout, /v3: NOT saved. This draft does not exist anymore/);
	renameSync(file("v3"), file("mine"));
	assert.match((await push()).stdout, /mine: saved as draft v3/);
	assert.equal(writes.at(-1)?.body.parent_version_id, "id-2");
});

test("a name used again is a new draft: the earlier one keeps its code", async () => {
	await pull();
	cpSync(file("current"), file("fix"), { recursive: true });
	edit("fix/code.ts", "f(2)", "f(22)");
	await push();
	rmSync(file("fix"), { recursive: true });
	cpSync(file("current"), file("fix"), { recursive: true });
	edit("fix/code.ts", "f(2)", "f(222)");
	assert.match((await push()).stdout, /fix: saved as draft v5/);
	assert.match(versions[3].content, /f\(22\)/);
	const { stdout } = await pull();
	assert.match(stdout, /fix: draft v5/);
	assert.match(stdout, /v4: draft v4/);
});

test("a push whose answer was lost is not saved twice", async () => {
	await pull();
	cpSync(file("current"), file("fix"), { recursive: true });
	edit("fix/code.ts", "f(2)", "f(22)");
	loseAnswer = true;
	assert.match((await push()).stderr, /Could not connect/);
	assert.match((await push()).stdout, /fix: saved as draft v4/);
	assert.equal(versions.length, 4);

	edit("libs/example.com.ts", "=> n", "=> n + 1");
	loseAnswer = true;
	assert.equal((await push()).code, 1);
	const again = await push();
	assert.equal(again.code, 0);
	assert.match(again.stdout, /already saved as v2, not live/);
	assert.equal(libs.length, 2);
	assert.equal((await pull()).code, 0);
});

test("an older version is never saved, nor its change lost", async () => {
	await pull("--history");
	edit("history/v1/code.ts", "f(1)", "f(11)");
	assert.match((await push()).stdout, /history\/v1: NOT saved. An older version never changes/);
	assert.match((await pull("--history")).stderr, /nothing was pulled: history\/v1/);
	assert.equal((await pull()).code, 1);
	renameSync(file("history/v1"), file("old"));
	assert.match((await push()).stdout, /old: saved as draft v4/);
	assert.equal((await pull()).code, 0);
	assert.equal((await pull("--history")).code, 0);
	await pull();
	assert.ok(existsSync(file("history/v1")));
});

test("new shared code is created only when the code here imports it", async () => {
	libs = [];
	await pull();
	writeFileSync(file("libs/example.com.ts"), "export const f = 1;");
	writeFileSync(file("libs/example.com.orig.ts"), "export const f = 1;");
	const { code, stdout } = await push();
	assert.equal(code, 1);
	assert.match(stdout, /libs\/example\.com\.ts: saved as v1/);
	assert.match(stdout, /orig\.ts: NOT saved. .*no code here imports lib:example\.com\.orig/);
});

test("a pull says when the shared code pushed is not made from the live version", async () => {
	await pull();
	edit("libs/example.com.ts", "=> n", "=> n + 1");
	await push();
	libs.push({ version_number: 3, content: "theirs", note: null });
	edit("libs/example.com.ts", "+ 1", "+ 2");
	await push();
	liveLib = 3;
	assert.match((await pull()).stdout, /v4, which you had, was not made from v3/);
	assert.equal(read("libs/example.com.ts"), "theirs");
});

test("a setting that Reduck would not take is refused, not saved again and again", async () => {
	await pull();
	edit("v3/version.json", '"none"', '"undetermined"');
	assert.match((await push()).stdout, /side_effects must be none or write/);
	writeFileSync(file("v3/version.json"), '{"version_id":"id-3","side_effects":"none"}');
	assert.match((await push()).stdout, /version\.json has no logged_in/);
	assert.deepEqual(writes, []);
});

test("a damaged state file is named, and one that points outside the folder is refused", async () => {
	await pull();
	const state = read(".reduck.json");
	writeFileSync(file(".reduck.json"), state.slice(0, 40));
	assert.match((await push()).stderr, /\.reduck\.json is damaged: delete it/);
	rmSync(file(".reduck.json"));
	assert.equal((await pull()).code, 0);
	for (const name of ["../victim", "..", "history/../../victim"]) {
		writeFileSync(file(".reduck.json"), state.replace('"current"', JSON.stringify(name)));
		assert.match((await pull()).stderr, /names a folder outside/);
	}
});
