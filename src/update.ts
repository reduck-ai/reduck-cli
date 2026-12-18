import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createReduckClient, getVersion } from "@reduck-ai/sdk";
import semver from "semver";
import { readConfig, writeConfig } from "./config.js";
import { extraHeaders } from "./extra.js";
import { appTarget } from "./targets.js";

export const VERSION = JSON.parse(
	readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")
).version as string;


const UPDATE_CHECK_TTL = 60 * 60 * 1000; // 1 hour

function notifyIfOutdated(latest: string): void {
	if (semver.lt(VERSION, latest))
		console.error(
			`\nUpdate available: ${latest} (current: ${VERSION})\nRun \`npm i -g @reduck-ai/cli\` to upgrade.\n`
		);
}

// Refresh the cached latest version in the background when the TTL has expired.
// Returns a function that prints the update notice — call it after the command.
export function checkForUpdate(): () => void {
	const config = readConfig();
	const fresh = config.last_checked_at && Date.now() - config.last_checked_at < UPDATE_CHECK_TTL;

	if (fresh)
		return () => {
			if (config.latest_version) notifyIfOutdated(config.latest_version);
		};

	let fetched: string | undefined;
	const done = (async () => {
		try {
			const ac = new AbortController();
			const timer = setTimeout(() => ac.abort(), 2000);
			const { data } = await getVersion({
				client: createReduckClient({ baseUrl: appTarget(), headers: extraHeaders() }),
				signal: ac.signal
			});
			clearTimeout(timer);
			if (data?.version) fetched = data.version;
		} catch {
			console.error("Failed to check for update.");
		} finally {
			// Re-read at write time: the fetch can take seconds, and writing back the
			// snapshot from before it would clobber any auth slot a concurrent
			// command persisted meanwhile.
			const current = readConfig();
			if (fetched) current.latest_version = fetched;
			current.last_checked_at = Date.now();
			writeConfig(current);
		}
	})();

	return async () => {
		await done;
		if (fetched) notifyIfOutdated(fetched);
	};
}
