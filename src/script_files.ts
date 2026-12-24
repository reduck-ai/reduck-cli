// `reduck pull` and `reduck push`: a script's versions and the shared code they import, as files.
//
//   current/          the live version. It never changes: copy it to make a draft
//   v16/              a draft, saved in place
//   <any name>/       a copy of a version, saved as a new draft
//   history/v12/      an older version (--history)
//   libs/<host>.ts    the shared code that the live version and the drafts import as lib:<host>
//   .reduck.json      what Reduck had at the last pull or push

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync
} from "node:fs";
import { join } from "node:path";
import type { Command } from "@commander-js/extra-typings";
import {
	createDraftScriptVersion,
	getScript,
	getScriptLib,
	getScriptVersion,
	listScriptLibVersions,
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
	/** By folder, `history/v12` included. `hash` is of the version as Reduck had it. */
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
	// No answer at all: the request may have been served, so no one can say that it was refused.
	if (!response && error instanceof Error) throw error;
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
	writeVersionFile(folder, v);
}

function writeVersionFile(folder: string, v: ScriptVersion): void {
	writeFileSync(
		join(folder, VERSION_FILE),
		toJson({
			version: v.version_number,
			version_id: v.id,
			parent_version_id: v.parent_version_id,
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

type Folder = { version_id: string; parent_version_id: string | null; fields: Fields };

/** What a folder holds, and the version it is or was copied from. The values go to Reduck as they
 *  are, which checks them. */
function readFolder(folder: string): Folder {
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
	const settings = readJson(folder, VERSION_FILE);
	const absent = ["version_id", "logged_in", "side_effects"].filter((k) => !(k in settings));
	if (absent.length) throw new Refusal(`${VERSION_FILE} has no ${absent.join(", no ")}.`);
	return {
		version_id: settings.version_id as string,
		parent_version_id: (settings.parent_version_id ?? null) as string | null,
		fields: {
			content: readFileSync(join(folder, CODE_FILES[language]), "utf8"),
			language,
			input_schema: readJson(folder, INPUT_FILE),
			output_schema: readJson(folder, OUTPUT_FILE),
			logged_in: settings.logged_in as Fields["logged_in"],
			side_effects: settings.side_effects as Fields["side_effects"]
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

const SITE = /^[\w-]+(\.[\w-]+)*$/;

function readState(dir: string): State | null {
	const path = join(dir, STATE_FILE);
	if (!existsSync(path)) return null;
	let state: State;
	try {
		state = JSON.parse(readFileSync(path, "utf8")) as State;
	} catch {
		throw new Error(`${path} is damaged: delete it, then pull again`);
	}
	// The names become paths, and the file may come with a folder that someone else shared.
	for (const name of Object.keys(state.folders))
		if (/[\\/]|^\.\.?$/.test(name.replace(/^history\/(?=v\d+$)/, "")))
			throw new Error(`${path} names a folder outside ${dir}: ${name}`);
	for (const host of Object.keys(state.libs))
		if (!SITE.test(host)) throw new Error(`${path} names no site: ${host}`);
	return state;
}

/** Whole or not at all: a push that is stopped here must not lose what it knows. */
function writeState(dir: string, state: State): void {
	const path = join(dir, STATE_FILE);
	writeFileSync(`${path}.tmp`, toJson(state));
	renameSync(`${path}.tmp`, path);
}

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
	for (const v of older) folders.set(`${HISTORY}/v${v.version_number}`, v);
	const hosts = new Set([...imported, ...Object.keys(before?.libs ?? {})]);
	const libs = await mapSome([...hosts].sort(), async (host) => {
		// The name becomes a path, and the script may be another user's.
		if (!SITE.test(host)) throw new Error(`lib:${host} is not a site`);
		return {
			host,
			lib: await orNull(answer(getScriptLib({ client, path: { handle: path.handle, host } })))
		};
	});
	const found = libs.flatMap(({ lib }) => (lib ? [lib] : []));

	// Shared code made from the live version, pushed and not promoted: the file stays as it is.
	const ahead = (host: string, live: number) => {
		const known = before?.libs[host];
		return known?.versions.includes(live) &&
			known.versions.at(-1) !== live &&
			libHash(libPath(dir, host)) === known.hash
			? known
			: undefined;
	};
	// An older version never changes, so a pull without --history leaves those on disk.
	const keptHistory = Object.entries(before?.folders ?? {}).filter(
		([name]) => name.startsWith(`${HISTORY}/`) && !folders.has(name)
	);
	const after: State = {
		app,
		script: path,
		folders: Object.fromEntries([
			...keptHistory,
			...[...folders].map(
				([name, v]) => [name, { version_id: v.id, hash: hashFields(v) }] as const
			)
		]),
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
				`${before ? "Push first, or delete" : "Move them elsewhere, or delete"} what you do not want to keep, then pull again`
		);

	const line = (name: string, what: string, note?: string | null) =>
		`  ${name}: ${what}${note ? `. ${note.split("\n")[0]}` : ""}`;
	for (const name of Object.keys(before?.folders ?? {}))
		if (!after.folders[name]) removeFolder(join(dir, name));
	for (const [name, v] of folders) writeFolder(join(dir, name), v);
	mkdirSync(join(dir, LIBS), { recursive: true });
	const libLines = libs.flatMap(({ host, lib }) => {
		if (!lib)
			return imported.has(host)
				? [`  lib:${host}: imported, but it does not exist, or you cannot read it`]
				: [];
		const { version_number: live, content, note } = lib.latest_version;
		const versions = before?.libs[host]?.versions ?? [];
		const pushed = versions.length > 1 ? versions.at(-1) : undefined;
		if (ahead(host, live))
			return [`  ${LIBS}/${host}.ts: shared code v${pushed}, not live (v${live} is)`];
		writeFileSync(libPath(dir, host), content);
		return [
			line(`${LIBS}/${host}.ts`, `shared code v${live}`, note),
			...(pushed && pushed > live && !versions.includes(live)
				? [
						`    v${pushed}, which you had, was not made from v${live}: to promote it would undo v${live}`
					]
				: [])
		];
	});
	writeState(dir, after);

	return [
		dir,
		...[...folders]
			.filter(([name]) => !name.startsWith(`${HISTORY}/`))
			.map(([name, v]) =>
				line(name, `${v.draft ? "draft" : "live version,"} v${v.version_number}`, v.note)
			),
		...(older.length ? [line(HISTORY, `${older.length} older versions`)] : []),
		...libLines
	].join("\n");
}

// ── push ──────────────────────────────────────────────────────────────────

async function pushLib(
	client: Client,
	state: State,
	host: string,
	content: string,
	imported: boolean,
	note?: string
): Promise<string> {
	const path = { handle: state.script.handle, host };
	const known = state.libs[host];
	const record = (version: number) => {
		const versions = [...(known?.versions ?? []), version];
		state.libs[host] = { versions, hash: hashLib(content) };
	};
	const live = (await orNull(answer(getScriptLib({ client, path }))))?.latest_version;
	// A version replaces the whole file: one made from an older file would undo the live one.
	if (live && !known?.versions.includes(live.version_number)) {
		if (hashLib(live.content) === hashLib(content)) {
			record(live.version_number);
			return `already live as v${live.version_number}`;
		}
		throw new Refusal(
			`Reduck has v${live.version_number} of this shared code, which this file was not made from. ` +
				`Move the file out of ${LIBS}, ${known ? "" : `push a version that imports lib:${host}, `}` +
				"pull again, then make your change in the file you get."
		);
	}
	// A first version is live at once, and no route deletes it.
	if (!live && !imported)
		throw new Refusal(
			`This shared code does not exist, and no code here imports lib:${host}. ` +
				"Import it to create it, or move the file elsewhere."
		);
	try {
		const saved = await answer(
			publishScriptLibVersion({ client, path, body: { content, ...(note ? { note } : {}) } })
		);
		record(saved.version_number);
		return [
			`saved as v${saved.version_number}, ${saved.latest ? "live now" : "not live until you promote it"}`,
			...saved.warnings
		].join("\n  ");
	} catch (e) {
		if (!(e instanceof ApiError && e.code === "no_changes")) throw e;
		// The newest version has this text: a push whose answer was lost, or someone else's.
		const newest = await answer(
			listScriptLibVersions({ client, path, query: { page_size: 1 } })
		);
		const { version_number, latest } = newest.data[0];
		record(version_number);
		return `already saved as v${version_number}, ${latest ? "live now" : "not live until you promote it"}`;
	}
}

async function patchDraft(
	client: Client,
	state: State,
	known: State["folders"][string],
	fields: Fields,
	note?: string
): Promise<ScriptVersion> {
	const path = { ...state.script, version_id: known.version_id };
	const remote = await orNull(answer(getScriptVersion({ client, path })));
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
	if (fields.side_effects === "undetermined" && remote.side_effects !== "undetermined")
		throw new Refusal(`${VERSION_FILE}: side_effects must be none or write.`);
	return answer(
		patchDraftScriptVersion({
			client,
			path,
			body: { ...bodyOf(fields), ...(note ? { note } : {}) }
		})
	);
}

async function createDraft(
	client: Client,
	state: State,
	{ version_id, parent_version_id, fields }: Folder,
	note?: string
): Promise<ScriptVersion> {
	const path = state.script;
	const hash = hashFields(fields);
	const same = Object.entries(state.folders).find(([, f]) => f.hash === hash);
	if (same) throw new Refusal(`It is the same as ${same[0]}, which Reduck has. Change it first.`);

	// A push whose answer was lost made this draft: another one would be its duplicate.
	const pulled = new Set(Object.values(state.folders).map((f) => f.version_id));
	const others = (await listVersions(client, path, "true")).filter((v) => !pulled.has(v.id));
	const read = await mapSome(others, ({ id }) =>
		answer(getScriptVersion({ client, path: { ...path, version_id: id } }))
	);
	const saved = read.find((v) => hashFields(withCode(v)) === hash);
	if (saved) return saved;

	const source = await orNull(
		answer(getScriptVersion({ client, path: { ...path, version_id } }))
	);
	// A copy of a draft is another change to the version that this draft changes.
	const parent = source && !source.draft ? source.id : parent_version_id;
	return answer(
		createDraftScriptVersion({
			client,
			path,
			body: {
				...bodyOf(fields),
				...(parent ? { parent_version_id: parent } : {}),
				note:
					note ??
					(source ? `Made from v${source.version_number}` : "Made from a deleted draft")
			}
		})
	);
}

/** "undetermined" cannot be declared: left out, the version keeps what it has. */
const bodyOf = ({ side_effects, ...rest }: Fields) => ({
	...rest,
	...(side_effects === "undetermined" ? {} : { side_effects })
});

async function pushFolder(
	client: Client,
	state: State,
	name: string,
	path: string,
	note?: string
): Promise<string> {
	if (name === CURRENT)
		throw new Refusal(
			"The live version never changes. Rename this folder to save it as a new draft, then pull again."
		);
	if (name.startsWith(`${HISTORY}/`))
		throw new Refusal(
			`An older version never changes. Move this folder out of ${HISTORY} and give it another name to save it as a new draft.`
		);
	const folder = readFolder(path);
	const known = state.folders[name];
	// Another version_id: the folder is a new copy, under the name of an earlier one.
	const isKnown = known?.version_id === folder.version_id;
	// A later pull gives this name to the folder of a draft.
	if (!isKnown && /^v\d+$/.test(name))
		throw new Refusal("Give the folder a name that is not a version number.");
	const saved = isKnown
		? await patchDraft(client, state, known, folder.fields, note)
		: await createDraft(client, state, folder, note);
	state.folders[name] = { version_id: saved.id, hash: hashFields(withCode(saved)) };
	if (!isKnown) writeVersionFile(path, saved);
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
				reason = "It is the same as the version it was copied from.";
			// Reduck hides from a reader of a public script that they cannot change it.
			else if (e instanceof ApiError && e.status === 404)
				reason = "The script does not exist anymore, or you cannot change it.";
			console.log(`${name}: NOT saved. ${reason}`);
		}
	};

	const list = (folder: string) =>
		existsSync(join(dir, folder)) ? readdirSync(join(dir, folder)) : [];
	const folders = [
		...list(".").filter((name) => name !== HISTORY && name !== LIBS),
		...list(HISTORY).map((name) => `${HISTORY}/${name}`)
	].flatMap((name) => {
		const hash = diskHash(join(dir, name));
		return hash === null ? [] : [{ name, hash }];
	});
	const imports = (host: string) =>
		folders.some(({ name }) =>
			Object.values(CODE_FILES)
				.map((file) => join(dir, name, file))
				.some(
					(file) =>
						existsSync(file) &&
						new RegExp(`["']lib:${host.replaceAll(".", "\\.")}["']`).test(
							readFileSync(file, "utf8")
						)
				)
		);

	for (const file of list(LIBS)) {
		const host = file.replace(/\.ts$/, "");
		if (host === file || !SITE.test(host)) continue;
		const content = readFileSync(join(dir, LIBS, file), "utf8");
		if (hashLib(content) === state.libs[host]?.hash) continue;
		await save(`${LIBS}/${file}`, () =>
			pushLib(client, state, host, content, imports(host), note)
		);
	}
	for (const { name, hash } of folders)
		if (hash !== state.folders[name]?.hash)
			await save(name, () => pushFolder(client, state, name, join(dir, name), note));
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
		.description(
			"Save what changed since `reduck pull`: a script as a draft, shared code as its next version."
		)
		.action(async (dir, opts) => {
			const saved = await pushScript(await deps.client(), deps.appTarget(), dir, opts.note);
			if (!saved) process.exitCode = 1;
		})
		.addHelpText(
			"after",
			`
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
  $ npx @reduck-ai/cli@latest api -X POST scripts/@me/example.com/lib/versions/<number>/promote   # shared code`
		);
}
