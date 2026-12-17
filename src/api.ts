// `reduck api` — any route of the Reduck API, called as the signed-in account, the way `gh api`
// calls GitHub's. The named commands cover the frequent tasks; this one covers the rest of the
// spec the app serves, with no release of the CLI when a route is added.

import { readFileSync } from "node:fs";
import type { Command } from "commander";

export type ApiDeps = {
	appTarget: () => string;
	/** The credential and the headers every request of the CLI carries. */
	headers: () => Promise<Record<string, string>>;
	/** The headers of a public request, which needs no sign-in. */
	publicHeaders: () => Record<string, string>;
};

export type ApiRequest = {
	method: string;
	path: string;
	headers: Record<string, string>;
	body?: string;
};

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const BODYLESS = ["GET", "DELETE"];

/**
 * `runs/abc` and `/api/runs/abc` are the same route. A full URL is refused: the request carries
 * the account's credential, which must reach the Reduck server only.
 */
export function apiPath(path: string): string {
	if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
		throw new Error(`give a path of the Reduck API, such as /api/me, not a URL: ${path}`);
	}
	return path.startsWith("/") ? path : `/api/${path}`;
}

/**
 * `key=value` gives a string, `key:=value` a JSON value (`limit:=10`, `tags:='["a"]'`), as in
 * HTTPie. Split on the first `=`, so a value can hold one.
 */
export function parseField(field: string): [string, unknown] {
	const eq = field.indexOf("=");
	if (eq <= 0) throw new Error(`a field is key=value or key:=json: ${field}`);
	const json = field[eq - 1] === ":";
	const key = field.slice(0, json ? eq - 1 : eq);
	const raw = field.slice(eq + 1);
	if (!key) throw new Error(`a field is key=value or key:=json: ${field}`);
	if (!json) return [key, raw];
	try {
		return [key, JSON.parse(raw)];
	} catch {
		throw new Error(`the value of ${key} is not valid JSON: ${raw}`);
	}
}

export function parseHeader(header: string): [string, string] {
	const colon = header.indexOf(":");
	if (colon <= 0) throw new Error(`a header is "Name: value": ${header}`);
	return [header.slice(0, colon).trim(), header.slice(colon + 1).trim()];
}

/**
 * The request the arguments describe. The fields of a GET or a DELETE go into the query, those of
 * another method into a JSON object body. With no -X, the request is a GET, or a POST with --input.
 */
export function buildRequest(
	path: string,
	fields: string[],
	opts: { method?: string; input?: string; header?: string[] },
	readInput: (file: string) => string
): ApiRequest {
	if (opts.input !== undefined && fields.length > 0) {
		throw new Error("give the body as fields or as --input, not both");
	}
	const method = (opts.method ?? "").toUpperCase() || (opts.input !== undefined ? "POST" : "GET");
	if (!METHODS.includes(method)) {
		throw new Error(`the method must be one of ${METHODS.join(", ")}: ${opts.method}`);
	}
	const parsed = fields.map(parseField);
	let target = apiPath(path);
	let body: string | undefined;
	if (opts.input !== undefined) {
		if (BODYLESS.includes(method)) throw new Error(`a ${method} request has no body`);
		body = readInput(opts.input);
	} else if (BODYLESS.includes(method)) {
		if (parsed.length > 0) {
			const query = new URLSearchParams(
				parsed.map(([k, v]): [string, string] => [
					k,
					typeof v === "string" ? v : JSON.stringify(v)
				])
			);
			target += `${target.includes("?") ? "&" : "?"}${query}`;
		}
	} else if (parsed.length > 0) {
		body = JSON.stringify(Object.fromEntries(parsed));
	}
	const headers = Object.fromEntries((opts.header ?? []).map(parseHeader));
	if (
		body !== undefined &&
		!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")
	) {
		headers["Content-Type"] = "application/json";
	}
	return { method, path: target, headers, body };
}

type Spec = {
	paths: Record<string, Record<string, { summary?: string; deprecated?: boolean } | unknown>>;
};

/** One line per operation of the spec: its method, its path and its summary. */
export function operationsText(spec: Spec): string {
	const rows: [string, string, string][] = [];
	for (const [path, item] of Object.entries(spec.paths)) {
		for (const [method, op] of Object.entries(item)) {
			if (!METHODS.includes(method.toUpperCase()) || typeof op !== "object" || op === null)
				continue;
			const { summary = "", deprecated } = op as { summary?: string; deprecated?: boolean };
			rows.push([
				method.toUpperCase(),
				path,
				deprecated ? `${summary} (deprecated)` : summary
			]);
		}
	}
	const width = Math.max(...rows.map(([, path]) => path.length));
	return rows.map(([m, p, s]) => `${m.padEnd(7)}${p.padEnd(width + 2)}${s}`.trimEnd()).join("\n");
}

/**
 * The path resolved on the Reduck server. `//host/x` and `/\host/x` are paths that a URL parser
 * resolves to another host, so the origin is checked after the resolution, not on the text.
 */
export function apiUrl(base: string, path: string): URL {
	const url = new URL(path, base);
	if (url.origin !== new URL(base).origin) {
		throw new Error(`give a path of the Reduck API, such as /api/me: ${path}`);
	}
	return url;
}

function errorMessage(text: string): string {
	try {
		const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
		const message = parsed.error ?? parsed.message;
		if (typeof message === "string") return message;
	} catch {
		// not the JSON envelope: the text itself is the message
	}
	return text.slice(0, 300);
}

/**
 * A redirect is followed by hand. An automatic follow would carry the credential to the storage
 * host a download redirects to: fetch drops `Authorization` on a cross-origin hop, but not
 * `X-API-Key`. A presigned link needs no credential, so the next hop gets none.
 */
async function send(url: URL, req: ApiRequest, auth: Record<string, string>): Promise<Response> {
	const res = await fetch(url, {
		method: req.method,
		headers: { ...auth, ...req.headers },
		body: req.body,
		redirect: "manual"
	});
	const location = res.headers.get("location");
	if (res.status < 300 || res.status >= 400 || !location) return res;
	const next = new URL(location, url);
	return next.origin === url.origin
		? fetch(next, { headers: { ...auth, ...req.headers }, redirect: "manual" })
		: fetch(next);
}

async function print(res: Response): Promise<void> {
	if (res.headers.get("content-type")?.includes("json")) {
		const text = await res.text();
		if (!text) return;
		try {
			console.log(JSON.stringify(JSON.parse(text), null, 2));
		} catch {
			console.log(text);
		}
		return;
	}
	process.stdout.write(Buffer.from(await res.arrayBuffer()));
}

function readInput(file: string): string {
	return readFileSync(file === "-" ? 0 : file, "utf8");
}

export function registerApiCommand(program: Command, deps: ApiDeps): void {
	program
		.command("api")
		.argument(
			"[path]",
			"The route, such as /api/me or runs/<id>/logs. Omit it to list the routes."
		)
		.argument("[fields...]", "key=value (a string) or key:=json (a JSON value).")
		.option(
			"-X, --method <method>",
			"GET, POST, PUT, PATCH or DELETE. Default: GET, or POST with --input."
		)
		.option("--input <file>", "Send the JSON body in this file. Use - for stdin.")
		.option(
			"-H, --header <header>",
			'Add a header, "Name: value". Repeat it to add more.',
			(val: string, prev: string[] | undefined) => [...(prev ?? []), val]
		)
		.description("Call a route of the Reduck API as your account and print the response.")
		.action(
			async (
				path: string | undefined,
				fields: string[],
				opts: { method?: string; input?: string; header?: string[] }
			) => {
				if (path === undefined) {
					const res = await fetch(new URL("/api/openapi.json", deps.appTarget()), {
						headers: deps.publicHeaders()
					});
					if (!res.ok)
						throw new Error(`cannot read the list of routes (HTTP ${res.status})`);
					console.log(operationsText((await res.json()) as Spec));
					return;
				}
				const req = buildRequest(path, fields, opts, readInput);
				const url = apiUrl(deps.appTarget(), req.path);
				const res = await send(url, req, await deps.headers());
				if (!res.ok) {
					console.error(
						`error: ${errorMessage(await res.text())} (HTTP ${res.status} on ${req.method} ${req.path})`
					);
					process.exitCode = 1;
					return;
				}
				await print(res);
			}
		)
		.addHelpText(
			"after",
			`
The fields of a GET or a DELETE go into the query. The fields of another
method make a JSON object body. The response body goes to stdout, as
indented JSON when it is JSON. On an HTTP error, the command writes the
error to stderr and exits with code 1. The requests use the API version of
this CLI. To use another version, add -H "Reduck-Version: <date>".

Examples:
  $ npx @reduck-ai/cli@latest api                     # list the routes
  $ npx @reduck-ai/cli@latest api /api/me
  $ npx @reduck-ai/cli@latest api runs page_size:=5
  $ npx @reduck-ai/cli@latest api runs/<run-id>/logs
  $ npx @reduck-ai/cli@latest api -X PATCH devices/<device-id> name=Laptop
  $ npx @reduck-ai/cli@latest api -X POST connectors/profiles --input profile.json`
		);
}
