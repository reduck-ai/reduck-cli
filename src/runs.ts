// What `run` sends to the app's run routes and how it reads their answers. Kept apart from the
// command itself so that each rule here is tested without a network.

import { extname } from "node:path";
import type { Run } from "@reduck-ai/sdk";

/** One script of a `run`, as the command line gave it. */
export interface RunStep {
	handle?: string;
	host: string;
	slug: string;
	args: Record<string, unknown>;
	versionId?: string;
	// File inputs for this step: declared input name → local source path.
	// Bound via `file:<name>=<path>` tokens after the step's --script address.
	files: Record<string, string>;
}

/** One script's outcome, as `run` prints it. */
export interface RunOutcome {
	result?: unknown;
	error?: string;
	runId?: string;
	// On a classified failure: the cause (script, user, site, device, internal) and the line that
	// says what to do about it. Both absent on success or when Reduck found no cause.
	errorType?: string;
	externalMessage?: string;
}

// The app's routes always name an owner; a script given without one is the caller's own.
const ME_HANDLE = "@me";

/** A step in the app's names. `files` maps each input to the id of a file already uploaded. */
export const apiStep = (step: RunStep, files: Record<string, string> = {}) => ({
	handle: step.handle ?? ME_HANDLE,
	host: step.host,
	slug: step.slug,
	args: step.args,
	...(step.versionId ? { version_id: step.versionId } : {}),
	...(Object.keys(files).length
		? {
				files: Object.fromEntries(
					Object.entries(files).map(([name, id]) => [name, { file_id: id }])
				)
			}
		: {})
});

// The same sentence reduck-backend stores on a step it skipped (runner.ts SKIPPED_AFTER_FAILURE),
// for a step the batch never answered for.
export const SKIPPED_AFTER_FAILURE =
	"never ran: an earlier script in this sequential batch failed, and a chain stops at the first failure";

export type RunRow = Pick<
	Run,
	"id" | "status" | "result" | "error_type" | "external_message" | "finished_at"
> & { batch_index?: number | null };

export const finished = (run: RunRow): boolean => run.finished_at !== null;

/** A run that ended, as `run` reports it. Every status but `success` is a failure. */
export function outcomeOf(run: RunRow): RunOutcome {
	const stored = (run.result ?? {}) as { result?: unknown; error?: string };
	if (run.status === "success") return { runId: run.id, result: stored.result };
	return {
		runId: run.id,
		error: stored.error ?? "no result recorded",
		...(run.error_type ? { errorType: run.error_type } : {}),
		...(run.external_message ? { externalMessage: run.external_message } : {})
	};
}

export const inScriptOrder = <T extends { batch_index?: number | null }>(runs: T[]): T[] =>
	[...runs].sort((a, b) => (a.batch_index ?? 0) - (b.batch_index ?? 0));

/** A batch is over when each run it answered for has ended, and either every script has a run or
 *  one of them failed: a sequential batch stops at its first failure. */
export const batchOver = (runs: RunRow[], total: number): boolean =>
	runs.every(finished) && (runs.length >= total || runs.some((r) => r.status !== "success"));

/** One outcome per script, in the order given: a script the batch has no run for never ran. */
export const batchOutcomes = (runs: RunRow[], total: number): RunOutcome[] =>
	Array.from({ length: total }, (_, i) =>
		runs[i] ? outcomeOf(runs[i]) : { error: SKIPPED_AFTER_FAILURE }
	);

/**
 * The app's sentence for a refused request, with the reason of each field it refused. The app
 * always names an owner, so a script it did not find among the caller's own may be an official
 * one: the hint names that address when the step was given with no owner.
 */
export function refusalText(
	error: unknown,
	status: number | undefined,
	host: string,
	steps: readonly RunStep[] = []
): string {
	const said = error as
		| { error?: unknown; variables?: Record<string, string[]>; script?: { host: string; slug: string } }
		| undefined;
	if (typeof said?.error !== "string")
		return `${host} answered ${status ?? "nothing"} to the run`;
	const fields = Object.entries(said.variables ?? {})
		.flatMap(([field, errors]) => errors.map((message) => `${field}: ${message}`))
		.join("; ");
	const missing = said.script;
	const unnamed =
		missing !== undefined &&
		steps.some((s) => s.handle === undefined && s.host === missing.host && s.slug === missing.slug);
	return `${said.error}${fields ? ` (${fields})` : ""}${
		unnamed ? `. If it is an official script, run reduck/${missing.host}/${missing.slug}` : ""
	}`;
}

// The same table as the worker's (reduck_worker/src/shared/mime.ts). A page reads `File.type` to
// check an upload before it sends it, so roughly right is enough; an unknown extension gets the
// generic type, as a real file picker gives a file it does not know.
const MIME_BY_EXT: Record<string, string> = {
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	txt: "text/plain",
	csv: "text/csv",
	json: "application/json",
	zip: "application/zip",
	doc: "application/msword",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	xls: "application/vnd.ms-excel",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
};

/** The media type of a local file, from its extension. */
export const mimeFor = (path: string): string =>
	MIME_BY_EXT[extname(path).slice(1).toLowerCase()] ?? "application/octet-stream";
