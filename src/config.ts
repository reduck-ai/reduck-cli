import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const CONFIG_DIR = join(homedir(), ".config", "reduck");
// REDUCK_CONFIG names another credentials file, so you can keep several identities.
const CONFIG_FILE = process.env.REDUCK_CONFIG ?? join(CONFIG_DIR, "config.json");

// Auth state is keyed by MCP origin: a client_id / token set is only meaningful
// relative to one authorization server, and each Reduck MCP fronts its own app.
// The update-check cache stays global. Stored 0600.

export interface StoredToken {
	access_token: string;
	expires_at: number;
}

export interface Auth {
	client_id?: string;
	client_secret?: string;
	/** The scope set the registration above was made with.
	 *
	 *  KEPT SO IT CAN BE COMPARED. A client is registered with what the server advertised at the
	 *  time, and the authorization endpoint refuses a request for anything outside it. When Reduck
	 *  adds a scope, a durable registration therefore turns every later login into "the following
	 *  scopes are invalid" — a wall with no way past it but deleting this file by hand. */
	scope?: string;
	refresh_token?: string;
	// Access tokens keyed by the RFC 8707 resource they were issued for. One authorization
	// server can protect several resources — the MCP server and the Reduck API are distinct
	// ones — and a token is valid only at the resource it names. So one login yields one
	// refresh token, and a per-resource access token is requested from it as needed.
	tokens?: Record<string, StoredToken>;
}

export interface Config {
	servers?: Record<string, Auth>; // keyed by MCP origin
	latest_version?: string;
	last_checked_at?: number;
}

// No migration from the pre-origin flat shape: legacy top-level auth keys are
// dropped (not lifted), so an old file reads as no `servers` → "not authenticated"
// → one re-login. Stripping on read lets the file self-heal to the canonical
// shape on the next write instead of carrying dead keys forever.
export function readConfig(): Config {
	if (!existsSync(CONFIG_FILE)) return {};
	try {
		const { client_id, client_secret, access_token, refresh_token, expires_at, ...clean } =
			JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
		return clean as Config;
	} catch {
		return {};
	}
}

// Atomic: write-then-rename, so a concurrent reader (e.g. checkForUpdate's
// background write racing another command) never sees a torn file — a torn
// read parses as {} and the next write would wipe every auth slot. The temp
// name is per-pid: parallel CLIs sharing one REDUCK_CONFIG
// each rename their own temp, so the second renamer never finds it already
// gone (ENOENT). Rename onto an existing destination is atomic — last writer
// wins, which is safe here (the value is a token + cache, not an accumulator).
export function writeConfig(config: Config): void {
	mkdirSync(dirname(CONFIG_FILE), { recursive: true });
	const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
	renameSync(tmp, CONFIG_FILE);
}

export const readAuth = (mcpUrl: string): Auth =>
	readConfig().servers?.[new URL(mcpUrl).origin] ?? {};

export function writeAuth(mcpUrl: string, auth: Auth): void {
	const config = readConfig();
	config.servers = { ...config.servers, [new URL(mcpUrl).origin]: auth };
	writeConfig(config);
}
