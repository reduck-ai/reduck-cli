// `list`, `read` and `whoami`: the app's script and account routes, through @reduck-ai/sdk, printed
// as the MCP's list_scripts, read_script and whoami print them
// (integrations/ts/mcp-server/src/server.ts, scripts/api.ts and billing.ts in the monorepo).

import * as YAML from "yaml";
import {
	getMe,
	getScript,
	getScriptBrowserStats,
	getScriptVersion,
	listAllScripts,
	listScripts,
	type BrowserStat,
	type PeriodUsage,
	type Quota
} from "@reduck-ai/sdk";
import type { createReduckClient } from "@reduck-ai/sdk";

type Client = ReturnType<typeof createReduckClient>;

// The app's routes always name an owner; a script given without one is the caller's own.
const ME_HANDLE = "@me";
const OFFICIAL_HANDLE = "reduck";

// One page of `list`, the same size as the MCP's.
export const LIST_PAGE_SIZE = 30;

export const LOGIN_HINT =
	"not authenticated: run `npx @reduck-ai/cli@latest login`, or set REDUCK_API_KEY";

/** The app's sentence, with the reason of each field it refused. An answer that is not the app's
 *  JSON (a page from a proxy in front of it) is shown as its text. */
export function extractDetail(error: unknown): string {
	if (typeof error === "object" && error !== null && "error" in error) {
		const inner = (error as { error: unknown }).error;
		const head = typeof inner === "string" ? inner : extractDetail(inner);
		const variables = (error as { variables?: unknown }).variables;
		const fields =
			typeof variables === "object" && variables !== null
				? Object.entries(variables as Record<string, string[]>)
						.map(([k, msgs]) => `${k}: ${msgs.join(", ")}`)
						.join("; ")
				: "";
		return fields ? `${head} (${fields})` : head;
	}
	if (typeof error === "object" && error !== null && "message" in error)
		return String((error as { message: unknown }).message);
	return typeof error === "object" && error !== null ? JSON.stringify(error) : String(error);
}

/** A refused call, led by what the command addressed. `hint` is the way out when there is one. */
function failure(status: number | undefined, subject: string, error: unknown, hint?: string): Error {
	const detail = extractDetail(error);
	const head =
		status === 404
			? `${subject} not found`
			: status === 403
				? detail
					? `${subject}: ${detail}`
					: `no access to ${subject}`
				: status === 401
					? LOGIN_HINT
					: `${subject}: ${detail}`;
	return new Error(hint && status !== 401 ? `${head}: ${hint}` : head);
}

// ── list ────────────────────────────────────────────────────────────────────

export interface ListOptions {
	host?: string;
	query?: string;
	visibility?: "public" | "private";
	archived?: "exclude" | "include" | "only";
}

/** One line per script, `@handle/host/slug [sideEffects] — description`, and a trailer when the
 *  page is not the last. Without a handle, the search covers the caller's own scripts, their
 *  projects' and the official ones. */
export async function listText(
	client: Client,
	handle: string | undefined,
	opts: ListOptions
): Promise<string> {
	const page = 0;
	const query = {
		page,
		page_size: LIST_PAGE_SIZE,
		host: opts.host || undefined,
		q: opts.query || undefined,
		visibility: opts.visibility,
		archived:
			opts.archived === "only"
				? ("true" as const)
				: opts.archived === "include"
					? undefined
					: ("false" as const)
	};
	const answer = handle
		? await listScripts({ client, path: { handle }, query })
		: await listAllScripts({ client, query });
	if (!answer.data)
		throw handle
			? failure(
					answer.response?.status,
					`owner ${handle}`,
					answer.error,
					"`list` without a handle searches everything you can reach"
				)
			: failure(answer.response?.status, "script search", answer.error);
	const { data, has_next_page: hasNextPage, total_count: totalCount } = answer.data;
	if (data.length === 0) return "(empty)";

	const lines = data.map((s) => {
		const sideEffects = s.current_version?.side_effects ?? "undetermined";
		const owner = s.author.handle;
		return `${owner ? `${owner}/` : ""}${s.host}/${s.slug}${
			sideEffects === "undetermined" ? "" : ` [${sideEffects}]`
		} — ${s.description}`;
	});
	const totalPages = totalCount != null ? Math.ceil(totalCount / LIST_PAGE_SIZE) : undefined;
	if (hasNextPage) {
		const pagesHint = totalPages != null ? ` (page ${page + 1}/${totalPages})` : "";
		lines.push(`\n…+more${pagesHint} — tighten the query or pass page=${page + 1}`);
	}
	if (totalCount != null) lines.push(`\n${totalCount} results total`);
	return lines.join("\n");
}

// ── read ────────────────────────────────────────────────────────────────────

export interface ReadTarget {
	handle?: string;
	host: string;
	slug: string;
	versionId?: string;
	code: boolean;
}

/** The contract as YAML, then the success rate of each browser setup, then the code when asked:
 *  each a block of its own. */
export async function readTexts(client: Client, t: ReadTarget): Promise<string[]> {
	const handle = t.handle ?? ME_HANDLE;
	const path = { handle, host: t.host, slug: t.slug };
	const address = `${handle}/${t.host}/${t.slug}`;
	const scriptRes = await getScript({ client, path });
	if (!scriptRes.data)
		throw failure(
			scriptRes.response?.status,
			`script ${address}`,
			scriptRes.error,
			t.handle ? undefined : `read ${OFFICIAL_HANDLE}/${t.host}/${t.slug} if it is an official script`
		);
	const script = scriptRes.data;

	let version = script.current_version;
	if (t.versionId) {
		const versionRes = await getScriptVersion({
			client,
			path: { ...path, version_id: t.versionId }
		});
		if (!versionRes.data)
			throw failure(
				versionRes.response?.status,
				`version ${t.versionId} of ${address}`,
				versionRes.error
			);
		version = versionRes.data;
	} else if (!version)
		throw new Error(
			`${t.host}/${t.slug} has no promoted version yet: pass --version-id to read one of its drafts`
		);

	// Best-effort: a failure reads as no stats, so it never breaks the read.
	const statsRes = await getScriptBrowserStats({
		client,
		path,
		query: { version_id: version.id }
	}).catch(() => undefined);
	const stats = statsRes?.data?.data ?? [];

	const contract = {
		name: script.name ?? script.slug,
		description: script.description,
		visibility: script.visibility,
		archived: script.archived_at !== null,
		loggedIn: version.logged_in ?? false,
		sideEffects: version.side_effects,
		// A version read names no time of its own: the time is the script's live version's.
		...(t.versionId ? {} : { updatedAt: script.updated_at }),
		input: version.input_schema,
		output: version.output_schema,
		...(version.note ? { note: version.note } : {})
	};
	const statsBlock = stats.length ? "\n\n" + renderBrowserStats(stats) : "";
	return [
		YAML.stringify(contract) + statsBlock,
		...(t.code && version.content ? [version.content] : [])
	];
}

// One labeled line per browser setup with its success percentage. region/country are absent for
// a device and "" for a cloud browser with no residential proxy: filter(Boolean) drops both.
function renderBrowserStats(rows: BrowserStat[]): string {
	const line = (r: BrowserStat) => {
		const label = [r.browser, r.region, r.country].filter(Boolean).join(" ");
		const pct = r.total ? Math.round((r.success / r.total) * 100) : 0;
		return `  ${label}  ${r.success}/${r.total}  ${pct}%`;
	};
	return "Success rate of different browser setups:\n" + rows.map(line).join("\n");
}

// ── whoami ──────────────────────────────────────────────────────────────────

/** The account, the scopes of the credential, this period's usage and the projects. */
export async function whoamiText(client: Client, scopes: string[]): Promise<string> {
	const { data: me, error, response } = await getMe({ client });
	if (!me) throw failure(response?.status, "your Reduck account", error);
	const handle = me.handle ?? "(no handle set)";
	const projects = me.projects.length
		? me.projects.map((p) => `  ${p.handle} (${p.role})`).join("\n")
		: "  (none)";
	return (
		`${handle} — ${me.name} <${me.email}>\nscopes: ${scopes.join(" ") || "(none)"}\n` +
		`${renderUsage(me.usage)}\nprojects:\n${projects}`
	);
}

type QuotaKey = "runs" | "browser_minutes" | "proxy_mb";

const QUOTA_ORDER: QuotaKey[] = ["runs", "browser_minutes", "proxy_mb"];
const QUOTAS: Record<QuotaKey, { short: string; unit: string }> = {
	runs: { short: "runs", unit: "" },
	browser_minutes: { short: "cloud browser", unit: "min" },
	proxy_mb: { short: "residential proxy", unit: "MB" }
};

// Floored to one decimal, never rounded up, so a counter is never overstated.
const num = (n: number): string => String(Math.floor(n * 10) / 10);

const overQuota = (q: Quota): boolean => q.limit !== null && q.used >= q.limit;

/** This period's budget as one line. */
export function renderUsage(usage: PeriodUsage | null): string {
	if (!usage) return "usage: no active period";
	const cell = (key: QuotaKey): string => {
		const { short, unit } = QUOTAS[key];
		const q = usage[key];
		if (q.limit === 0) return `${short} not included`;
		const limit = q.limit === null ? "∞" : num(q.limit);
		const over = overQuota(q) ? " (over)" : "";
		return `${short} ${num(q.used)}/${limit}${unit ? ` ${unit}` : ""}${over}`;
	};
	return `usage: ${QUOTA_ORDER.map(cell).join(" · ")} · resets ${usage.period_end.slice(0, 10)}`;
}

/** The scopes an OAuth access token was issued with, read from its claims. An API key names none,
 *  as the MCP showed it. Display only: the app checks the token, not this. */
export function tokenScopes(headers: Record<string, string>): string[] {
	const bearer = headers.Authorization?.match(/^Bearer\s+(.+)$/)?.[1];
	const payload = bearer?.split(".")[1];
	if (!payload) return [];
	try {
		const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
			scope?: unknown;
		};
		return typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
	} catch {
		return [];
	}
}
