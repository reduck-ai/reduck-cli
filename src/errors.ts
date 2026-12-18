// What the app answers when it refuses a call, as every command prints it.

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
