// `reduck pull` and `reduck push`: a script's versions and the shared code they import, as files.
//
//   current/          the live version. It never changes: copy it to make a draft
//   v16/              a draft, saved in place
//   <any name>/       a copy of a version, saved as a new draft
//   history/v12/      an older version (--history)
//   libs/<host>.ts    the shared code that the live version and the drafts import as lib:<host>
//   .reduck.json      what Reduck had at the last pull or push

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "@commander-js/extra-typings";
import {
	createDraftScriptVersion,
	getScript,
	getScriptLib,
	getScriptVersion,
	listScriptVersions,
	patchDraftScriptVersion,
	publishScriptLibVersion,
	ScriptLanguage,
	type createReduckClient,
	type ScriptVersion,
	type ScriptVersionSummary
} from "@reduck-ai/sdk";
import { extractDetail, LOGIN_HINT } from "./errors.js";

type Client = ReturnType<typeof createReduckClient>;

export type ScriptFilesDeps = {
	appTarget: () => string;
	client: () => Promise<Client>;
	parseAddress: (address: string) => { handle?: string; host: string; slug: string };
};

const CURRENT = "current";
const HISTORY = "history";
const LIBS = "libs";
const STATE_FILE = ".reduck.json";
const CODE_FILES = {
	[ScriptLanguage.TYPESCRIPT]: "code.ts",
	[ScriptLanguage.JAVASCRIPT]: "code.js"
};
const INPUT_FILE = "input.json";
const OUTPUT_FILE = "output.json";
const VERSION_FILE = "version.json";
const VERSION_FILES = [...Object.values(CODE_FILES), INPUT_FILE, OUTPUT_FILE, VERSION_FILE];

/** What a push sends for a version. */
type Fields = Pick<ScriptVersion, "language" | "logged_in" | "side_effects"> & {
	content: string;
	input_schema: Record<string, unknown>;
	output_schema: Record<string, unknown>;
};

type State = {
	app: string;
	script: { handle: string; host: string; slug: string };
	/** `hash` is of the version as Reduck had it. */
	folders: Record<string, { version_id: string; hash: string }>;
	/** `versions` are those the file was: the pulled one, then each one pushed from it. */
	libs: Record<string, { versions: number[]; hash: string }>;
};

/** Why a folder or a file is not saved. It stops no other one. */
class Refusal extends Error {}

class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number | undefined,
		readonly code: unknown
	) {
		super(message);
	}
}

async function answer<T>(
	call: Promise<{ data?: T; error?: unknown; response?: Response }>
): Promise<T> {
	const { data, error, response } = await call;
	if (data !== undefined) return data;
	const status = response?.status;
	throw new ApiError(
		status === 401 ? LOGIN_HINT : error ? extractDetail(error) : `Reduck answered ${status}`,
		status,
		(error as { code?: unknown } | undefined)?.code
	);
}

const orNull = <T>(call: Promise<T>): Promise<T | null> =>
	call.catch((e) => {
		if (e instanceof ApiError && e.status === 404) return null;
		throw e;
	});

/** `fn` over the items, a few requests at a time. */
async function mapSome<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = [];
	for (let i = 0; i < items.length; i += 8)
		results.push(...(await Promise.all(items.slice(i, i + 8).map(fn))));
	return results;
}

// Postgres does not keep the order of a schema's keys, and an editor can indent a file again:
// neither is a change.
const sortKeys = (_key: string, value: unknown) =>
	value && typeof value === "object" && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
		: value;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const hashFields = ({
	content,
	language,
	input_schema,
	output_schema,
	logged_in,
	side_effects
}: Fields) =>
	sha256(
		JSON.stringify(
			{ content, language, input_schema, output_schema, logged_in, side_effects },
			sortKeys
		)
	);

// Reduck trims shared code when it saves it.
const hashLib = (content: string) => sha256(content.trim());

const toJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function withCode(v: ScriptVersion): ScriptVersion & { content: string } {
	if (v.content === undefined)
		throw new Error("only the members of the project that owns this script can read its code");
	return { ...v, content: v.content };
}

function removeFolder(folder: string): void {
	for (const name of VERSION_FILES) rmSync(join(folder, name), { force: true });
	if (existsSync(folder) && !readdirSync(folder).length) rmSync(folder, { recursive: true });
}

function writeFolder(folder: string, v: ScriptVersion & { content: string }): void {
	removeFolder(folder);
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, CODE_FILES[v.language]), v.content);
	writeFileSync(join(folder, INPUT_FILE), toJson(v.input_schema));
	writeFileSync(join(folder, OUTPUT_FILE), toJson(v.output_schema));
	writeFileSync(
		join(folder, VERSION_FILE),
		toJson({
			version: v.version_number,
			logged_in: v.logged_in,
			side_effects: v.side_effects
		})
	);
}

function readJson(folder: string, name: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(join(folder, name), "utf8"));
	} catch {
		throw new Refusal(`${name} is not valid JSON.`);
	}
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Refusal(`${name} is not a JSON object.`);
	return value as Record<string, unknown>;
}

/** The version a folder holds, and the number of the version it was copied from. The values of
 *  version.json go to Reduck as they are, which checks them. */
function readFolder(folder: string): { version: unknown; fields: Fields } {
	const missing = [INPUT_FILE, OUTPUT_FILE, VERSION_FILE].filter(
		(name) => !existsSync(join(folder, name))
	);
	const languages = Object.values(ScriptLanguage).filter((l) =>
		existsSync(join(folder, CODE_FILES[l]))
	);
	if (!languages.length) missing.unshift(Object.values(CODE_FILES).join(" or "));
	if (missing.length)
		throw new Refusal(
			`It has no ${missing.join(", no ")}. Copy the whole folder of a version, then change the copy.`
		);
	if (languages.length > 1)
		throw new Refusal(`Keep one of ${Object.values(CODE_FILES).join(" and ")}.`);
	const [language] = languages;
	const { version, logged_in, side_effects } = readJson(folder, VERSION_FILE);
	return {
		version,
		fields: {
			content: readFileSync(join(folder, CODE_FILES[language]), "utf8"),
			language,
			input_schema: readJson(folder, INPUT_FILE),
			output_schema: readJson(folder, OUTPUT_FILE),
			logged_in: logged_in as Fields["logged_in"],
			side_effects: side_effects as Fields["side_effects"]
		}
	};
}

/** Null when there is no version on disk, "" when the files do not make one. */
function diskHash(folder: string): string | null {
	if (!VERSION_FILES.some((name) => existsSync(join(folder, name)))) return null;
	try {
		return hashFields(readFolder(folder).fields);
	} catch (e) {
		if (e instanceof Refusal) return "";
		throw e;
	}
}

const libPath = (dir: string, host: string) => join(dir, LIBS, `${host}.ts`);

const libHash = (path: string): string | null =>
	existsSync(path) ? hashLib(readFileSync(path, "utf8")) : null;

const readState = (dir: string): State | null =>
	existsSync(join(dir, STATE_FILE))
		? (JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8")) as State)
		: null;

const writeState = (dir: string, state: State) =>
	writeFileSync(join(dir, STATE_FILE), toJson(state));

const addressOf = ({ handle, host, slug }: State["script"]) => `${handle}/${host}/${slug}`;

async function listVersions(
	client: Client,
	path: State["script"],
	draft?: "true" | "false"
): Promise<ScriptVersionSummary[]> {
	const versions: ScriptVersionSummary[] = [];
	for (let page = 0; ; page++) {
		const { data, has_next_page } = await answer(
			listScriptVersions({ client, path, query: { page, page_size: 100, draft } })
		);
		versions.push(...data);
		if (!has_next_page) return versions;
	}
}

// ── pull ──────────────────────────────────────────────────────────────────

/** Writes the script under `out`, or under its address, and returns what to print. Nothing is
 *  written when a file that it would replace holds a change that is not pushed. */
export async function pullScript(
	client: Client,
	app: string,
	address: { handle: string; host: string; slug: string },
	opts: { out?: string; history?: boolean }
): Promise<string> {
	const script = await answer(getScript({ client, path: address }));
	const path = { handle: script.author.handle, host: script.host, slug: script.slug };
	const dir = opts.out ?? join(path.handle, path.host, path.slug);
	const before = readState(dir);
	if (before && (before.app !== app || addressOf(before.script) !== addressOf(path)))
		throw new Error(
			`${dir} holds ${addressOf(before.script)} of ${before.app}: give another folder with --out`
		);

	const read = async ({ id }: { id: string }) =>
		withCode(await answer(getScriptVersion({ client, path: { ...path, version_id: id } })));
	const current = script.current_version && withCode(script.current_version);
	const drafts = await mapSome(await listVersions(client, path, "true"), read);
	const older = opts.history
		? await mapSome(
				(await listVersions(client, path, "false")).filter((v) => v.id !== current?.id),
				read
			)
		: [];

	// A draft made from a folder keeps the name of that folder.
	const names = new Map(
		Object.entries(before?.folders ?? {}).map(([name, f]) => [f.version_id, name])
	);
	const folders = new Map([
		...(current ? [[CURRENT, current] as const] : []),
		...drafts.map((v) => [names.get(v.id) ?? `v${v.version_number}`, v] as const)
	]);
	const imported = new Set([...folders.values()].flatMap((v) => v.libraries ?? []));
	const libs = await mapSome([...imported].sort(), async (host) => {
		// The name becomes a path, and the script may be another user's.
		if (!/^[\w-]+(\.[\w-]+)*$/.test(host)) throw new Error(`lib:${host} is not a site`);
		return {
			host,
			lib: await orNull(answer(getScriptLib({ client, path: { handle: path.handle, host } })))
		};
	});
	const found = libs.flatMap(({ lib }) => (lib ? [lib] : []));

	// Shared code pushed and not promoted: the file is ahead of the live version, so it stays.
	const ahead = (host: string, live: number) => {
		const known = before?.libs[host];
		return known !== undefined &&
			(known.versions.at(-1) ?? 0) > live &&
			libHash(libPath(dir, host)) === known.hash
			? known
			: undefined;
	};
	const after: State = {
		app,
		script: path,
		folders: Object.fromEntries(
			[...folders].map(([name, v]) => [name, { version_id: v.id, hash: hashFields(v) }])
		),
		libs: {
			...before?.libs,
			...Object.fromEntries(
				found.map(({ host, latest_version: v }) => [
					host,
					ahead(host, v.version_number) ?? {
						versions: [v.version_number],
						hash: hashLib(v.content)
					}
				])
			)
		}
	};

	const lost = (hash: string | null, was?: { hash: string }, willBe?: { hash: string }) =>
		hash !== null && hash !== was?.hash && hash !== willBe?.hash;
	const unpushed = [
		...[...new Set([...Object.keys(before?.folders ?? {}), ...folders.keys()])].filter((name) =>
			lost(diskHash(join(dir, name)), before?.folders[name], after.folders[name])
		),
		...found
			.filter(({ host }) =>
				lost(libHash(libPath(dir, host)), before?.libs[host], after.libs[host])
			)
			.map(({ host }) => `${LIBS}/${host}.ts`)
	];
	if (unpushed.length)
		throw new Error(
			`nothing was pulled: ${unpushed.join(", ")} in ${dir} changed and would be replaced. ` +
				"Push first, or delete what you do not want to keep, then pull again"
		);

	for (const name of Object.keys(before?.folders ?? {}))
		if (!folders.has(name)) removeFolder(join(dir, name));
	for (const [name, v] of folders) writeFolder(join(dir, name), v);
	for (const v of older) writeFolder(join(dir, HISTORY, `v${v.version_number}`), v);
	mkdirSync(join(dir, LIBS), { recursive: true });
	for (const { host, latest_version: v } of found)
		if (!ahead(host, v.version_number)) writeFileSync(libPath(dir, host), v.content);
	writeState(dir, after);

	const line = (name: string, what: string, note?: string | null) =>
		`  ${name}: ${what}${note ? `. ${note.split("\n")[0]}` : ""}`;
	return [
		dir,
		...[...folders].map(([name, v]) =>
			line(name, `${v.draft ? "draft" : "live version,"} v${v.version_number}`, v.note)
		),
		...(older.length ? [line(HISTORY, `${older.length} older versions`)] : []),
		...libs.map(({ host, lib }) => {
			if (!lib) return line(`lib:${host}`, "imported, but this shared code does not exist");
			const { version_number, note } = lib.latest_version;
			const pushed = ahead(host, version_number)?.versions.at(-1);
			return pushed
				? line(
						`${LIBS}/${host}.ts`,
						`shared code v${pushed}, not live (v${version_number} is)`
					)
				: line(`${LIBS}/${host}.ts`, `shared code v${version_number}`, note);
		})
	].join("\n");
}

// ── push ──────────────────────────────────────────────────────────────────

async function pushLib(
	client: Client,
	state: State,
	host: string,
	content: string,
	note?: string
): Promise<string> {
	const path = { handle: state.script.handle, host };
	const known = state.libs[host];
	const live = (await orNull(answer(getScriptLib({ client, path }))))?.latest_version;
	// A version replaces the whole file: one made from an older file would undo the live one.
	if (live && !known?.versions.includes(live.version_number))
		throw new Refusal(
			`Reduck has v${live.version_number} of this shared code, which this file was not made from. ` +
				`Move the file out of ${LIBS}, pull again, then make your change in the file you get.`
		);
	const saved = await answer(
		publishScriptLibVersion({ client, path, body: { content, ...(note ? { note } : {}) } })
	);
	state.libs[host] = {
		versions: [...(known?.versions ?? []), saved.version_number],
		hash: hashLib(content)
	};
	return [
		`saved as v${saved.version_number}, ${saved.latest ? "live now" : "not live until you promote it"}`,
		...saved.warnings
	].join("\n  ");
}

async function pushFolder(
	client: Client,
	state: State,
	name: string,
	folder: string,
	versions: () => Promise<ScriptVersionSummary[]>,
	note?: string
): Promise<string> {
	if (name === CURRENT)
		throw new Refusal(
			"The live version never changes. Rename this folder to save it as a new draft, then pull again."
		);
	const { version, fields } = readFolder(folder);
	const { side_effects, ...rest } = fields;
	const body = {
		...rest,
		// "undetermined" cannot be declared: left out, the version keeps what it has.
		...(side_effects === "undetermined" ? {} : { side_effects })
	};
	const path = state.script;
	const known = state.folders[name];
	let saved: ScriptVersion;
	if (known) {
		const versionPath = { ...path, version_id: known.version_id };
		const remote = await orNull(answer(getScriptVersion({ client, path: versionPath })));
		if (!remote?.draft)
			throw new Refusal(
				`${remote ? "This version is promoted, so it never changes" : "This draft does not exist anymore"}. ` +
					"Rename the folder to save it as a new draft."
			);
		const remoteHash = hashFields(withCode(remote));
		// Equal to what is on disk: an earlier push saved it, and stopped before it could say so.
		if (remoteHash !== known.hash && remoteHash !== hashFields(fields))
			throw new Refusal(
				"Someone changed this draft since you pulled it. Rename the folder to keep your change, " +
					"then pull again to get theirs."
			);
		saved = await answer(
			patchDraftScriptVersion({
				client,
				path: versionPath,
				body: { ...body, ...(note ? { note } : {}) }
			})
		);
	} else {
		// A later pull gives this name to the folder of a draft.
		if (/^v\d+$/.test(name))
			throw new Refusal("Give the folder a name that is not a version number.");
		const source = (await versions()).find((v) => v.version_number === version);
		if (!source)
			throw new Refusal(`${VERSION_FILE}: the script has no version ${String(version)}.`);
		// A copy of a draft is another change to the version that this draft changes.
		const parent = source.draft ? source.parent_version_id : source.id;
		saved = await answer(
			createDraftScriptVersion({
				client,
				path,
				body: {
					...body,
					...(parent ? { parent_version_id: parent } : {}),
					note: note ?? `Made from v${source.version_number}`
				}
			})
		);
	}
	state.folders[name] = { version_id: saved.id, hash: hashFields(withCode(saved)) };
	return `saved as draft v${saved.version_number}, version_id ${saved.id}`;
}

/** Saves what changed in `dir` since the last pull or push, each folder and file on its own, and
 *  prints a line for each one. Answers whether all of them were saved. */
export async function pushScript(
	client: Client,
	app: string,
	dir: string,
	note?: string
): Promise<boolean> {
	const state = readState(dir);
	if (!state)
		throw new Error(`${dir} holds no pulled script: give the folder that \`reduck pull\` made`);
	if (state.app !== app)
		throw new Error(`${dir} was pulled from ${state.app}: set REDUCK_APP_URL to push it there`);

	let saved = 0;
	let refused = 0;
	const save = async (name: string, push: () => Promise<string>) => {
		try {
			const line = await push();
			// After each one: a push that stops halfway knows what it saved.
			writeState(dir, state);
			saved++;
			console.log(`${name}: ${line}`);
		} catch (e) {
			if (!(e instanceof Refusal || e instanceof ApiError) || (e as ApiError).status === 401)
				throw e;
			refused++;
			let reason = e.message;
			if (e instanceof ApiError && e.code === "no_changes")
				reason = "Reduck has a version with the same code.";
			// Reduck hides from a reader of a public script that they cannot change it.
			else if (e instanceof ApiError && e.status === 404)
				reason = "The script does not exist anymore, or you cannot change it.";
			console.log(`${name}: NOT saved. ${reason}`);
		}
	};

	const libFiles = existsSync(join(dir, LIBS))
		? readdirSync(join(dir, LIBS)).filter((f) => f.endsWith(".ts") && !f.startsWith("."))
		: [];
	for (const file of libFiles) {
		const host = file.slice(0, -".ts".length);
		const content = readFileSync(join(dir, LIBS, file), "utf8");
		if (hashLib(content) === state.libs[host]?.hash) continue;
		await save(`${LIBS}/${file}`, () => pushLib(client, state, host, content, note));
	}

	let listed: Promise<ScriptVersionSummary[]> | undefined;
	const versions = () => (listed ??= listVersions(client, state.script));
	const names = readdirSync(dir, { withFileTypes: true })
		.filter((e) => e.isDirectory() && e.name !== HISTORY && e.name !== LIBS)
		.map((e) => e.name);
	for (const name of names) {
		const hash = diskHash(join(dir, name));
		if (hash === null || hash === state.folders[name]?.hash) continue;
		await save(name, () => pushFolder(client, state, name, join(dir, name), versions, note));
	}
	if (!saved && !refused) console.log("Nothing changed, so nothing was saved.");
	return refused === 0;
}

// ── Commands ──────────────────────────────────────────────────────────────

export function registerScriptFilesCommands(program: Command, deps: ScriptFilesDeps): void {
	program
		.command("pull")
		.argument("<script>", "The script's address: [<handle>/]<host>/<slug>.")
		.option("--out <dir>", "The folder to write to (default: ./<handle>/<host>/<slug>).")
		.option("--history", "Get the older versions too, in history/.")
		.description("Get a script and the shared code it imports as files, to read and edit them.")
		.action(async (address, opts) => {
			const { handle = "@me", host, slug } = deps.parseAddress(address);
			console.log(
				await pullScript(
					await deps.client(),
					deps.appTarget(),
					{ handle, host, slug },
					opts
				)
			);
		})
		.addHelpText(
			"after",
			`
The folder holds:
  current/         the live version: code.ts (or code.js), input.json and
                   output.json (its schemas), version.json (its settings)
  v16/             a draft, one folder each
  history/v12/     an older version, with --history
  libs/<host>.ts   the shared code that these versions import as lib:<host>

To change the script, edit the folder of a draft, or copy current to a new
folder and edit the copy. Then save with \`reduck push\`. A pull never replaces
a change that you did not push.

Examples:
  $ npx @reduck-ai/cli@latest pull example.com/get_title
  $ npx @reduck-ai/cli@latest pull @user/example.com/get_title --out ./get_title --history`
		);

	program
		.command("push")
		.argument("[dir]", "The folder that `reduck pull` made.", ".")
		.option("--note <text>", "Why you made the change, kept with each version saved.")
		.description("Save the files that changed since `reduck pull` as drafts.")
		.action(async (dir, opts) => {
			const saved = await pushScript(await deps.client(), deps.appTarget(), dir, opts.note);
			if (!saved) process.exitCode = 1;
		})
		.addHelpText(
			"after",
			`
A changed draft is saved in place. A new folder, such as a copy of current,
becomes a new draft. A changed file of libs/ becomes the next version of that
shared code. The live versions do not change until you promote, except that the
first version of a new shared code is live at once. Exit code 0 only if every
change was saved.

Examples:
  $ cd @user/example.com/get_title && cp -r current fix   # then edit fix/code.ts
  $ npx @reduck-ai/cli@latest push --note "Read the new title"
  $ npx @reduck-ai/cli@latest run --script example.com/get_title --version-id <version_id>
  $ npx @reduck-ai/cli@latest api -X POST scripts/@me/example.com/get_title/versions/<version_id>/promote
  $ npx @reduck-ai/cli@latest api -X POST scripts/@me/example.com/lib/versions/<number>/promote   # shared code`
		);
}
