import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readAuth, readConfig, writeAuth, writeConfig, type Auth } from "./config.js";
import { LOGIN_HINT } from "./errors.js";
import { extraAuthParams, extraHeaders } from "./extra.js";
import { openBrowser } from "./open.js";
import { mcpTarget } from "./targets.js";

// A plain OAuth 2.1 client: discover the resource, discover its authorization server, register,
// then authorization code + PKCE with an RFC 8707 `resource`. Nothing here is Reduck-specific.

// A loopback IP literal rather than the name `localhost`, per RFC 8252 (section 8.3): `localhost`
// resolves through the host file and may land on a non-loopback interface, and the port comparison
// is only waived for loopback IPs.
const CALLBACK_HOST = "127.0.0.1";
// The port is claimed from the OS per login, so it is not a well-known port another local process
// can hold or squat on ahead of this one. RFC 8252 (section 7.3) requires the authorization server
// to allow any port on a loopback redirect, which is what lets a registration made under one port
// still match a request made under the next.
const registeredCallbackUri = (port: number): string => `http://${CALLBACK_HOST}:${port}/callback`;
const CALLBACK_PATH = "/callback";

interface AuthServer {
	resource: string;
	issuer: string;
	scope: string;
	authorization_endpoint: string;
	token_endpoint: string;
	registration_endpoint: string;
	revocation_endpoint?: string;
}

// OAuth 2.1 (section 1.5) and the MCP authorization specification both require every authorization
// server endpoint to be reached over TLS. A discovered document names the URLs this client is about
// to send a registration, an authorization code and a refresh token to, so a plain-http value there
// puts all three on the wire in the clear and lets anyone on the path rewrite them. Loopback is the
// documented local-development target and is exempt, because it never leaves the machine.
function requireSecureEndpoint(value: unknown, name: string): string {
	if (typeof value !== "string" || value === "")
		throw new Error(`authorization server metadata is missing ${name}`);
	const url = new URL(value);
	// `localhost` is included here, unlike in the redirect URI this client listens on: the risk RFC
	// 8252 (section 8.3) names is binding a listener to a name that may resolve off-loopback, which
	// does not apply to an outbound request to the local dev stack.
	const loopback = ["127.0.0.1", "::1", "[::1]", "localhost"].includes(url.hostname);
	if (url.protocol !== "https:" && !loopback)
		throw new Error(
			`${name} "${value}" is not https. Refusing to run OAuth over an unencrypted connection.`
		);
	return value;
}

// MCP: probe the endpoint unauthenticated and use the resource_metadata URL from the
// WWW-Authenticate challenge when present; otherwise fall back to the RFC 9728 well-known URL.
const redact = (url: string, secrets: string[]): string =>
	secrets.reduce((u, v) => (v ? u.replaceAll(encodeURIComponent(v), "***").replaceAll(v, "***") : u), url);

async function resourceMetadataUrl(mcpUrl: string, signal?: AbortSignal): Promise<string> {
	try {
		const res = await fetch(mcpUrl, { method: "GET", signal });
		const match = res.headers.get("www-authenticate")?.match(/resource_metadata="([^"]+)"/i);
		if (match?.[1]) return match[1];
	} catch {
		// probe failed; fall back to the well-known URL
	}
	return new URL("/.well-known/oauth-protected-resource", mcpUrl).href;
}

async function fetchJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
	const res = await fetch(url, init);
	if (!res.ok) {
		const body = await res.text().catch(() => "");
		let detail = body;
		try {
			const j = JSON.parse(body);
			detail = j.error_description ?? j.error ?? body;
		} catch {}
		throw new Error(
			`${init?.method ?? "GET"} ${url} → HTTP ${res.status}${detail ? `: ${detail}` : ""}`
		);
	}
	return (await res.json()) as Record<string, unknown>;
}

// Discover the MCP's authorization server + the resource/scopes it expects
// (RFC 9728 → RFC 8414). The resource indicator is what stamps the token's
// audience to this MCP — the whole reason a plain app login won't authorize it.
async function discover(mcpUrl: string, signal?: AbortSignal): Promise<AuthServer> {
	const pr = await fetchJson(await resourceMetadataUrl(mcpUrl, signal), { signal });
	// RFC 9728 (section 3.3): the PRM resource MUST equal the identifier the well-known
	// URL was built from, else the document MUST NOT be used.
	if (pr.resource && pr.resource !== new URL(mcpUrl).origin)
		throw new Error(
			`resource mismatch: PRM says "${pr.resource}", expected "${new URL(mcpUrl).origin}"`
		);
	const as = (pr.authorization_servers as string[] | undefined)?.[0];
	if (!as) throw new Error(`${mcpUrl} advertises no authorization server`);
	// MCP requires trying the well-known endpoints in priority order, accepting the first whose
	// issuer round-trips per RFC 8414 (section 3.3). A path-bearing issuer has three candidates
	// (RFC 8414 OAuth path-insertion, OIDC path-insertion, then OIDC path-appending); a path-less
	// issuer has the two root variants. The well-known segment goes between host and path.
	const asUrl = new URL(as);
	const path = asUrl.pathname.replace(/\/$/, "");
	const wk = "/.well-known";
	const candidates = path
		? [
				`${asUrl.origin}${wk}/oauth-authorization-server${path}`,
				`${asUrl.origin}${wk}/openid-configuration${path}`,
				`${asUrl.origin}${path}${wk}/openid-configuration`
			]
		: [
				`${asUrl.origin}${wk}/oauth-authorization-server`,
				`${asUrl.origin}${wk}/openid-configuration`
			];
	let meta: Record<string, unknown> | undefined;
	for (const url of candidates) {
		try {
			const m = await fetchJson(url, { headers: extraHeaders(), signal });
			// RFC 8414 (section 3.3): the document is usable only if its `issuer` is identical
			// to the identifier the URL was built from. A mismatch means try the next candidate,
			// never adopt the document.
			if (m.issuer === as) {
				meta = m;
				break;
			}
		} catch {
			// try the next candidate
		}
	}
	if (!meta)
		throw new Error(
			`no authorization server metadata with matching issuer for "${as}". If the server needs a header of its own, set REDUCK_EXTRA_HEADERS, or use an API key (REDUCK_API_KEY).`
		);
	// PKCE support is not otherwise discoverable, so a client must refuse to proceed when the
	// authorization server does not advertise S256 (MCP authorization, "Authorization Code
	// Protection").
	const challengeMethods = (meta.code_challenge_methods_supported as string[] | undefined) ?? [];
	if (!challengeMethods.includes("S256"))
		throw new Error(`"${as}" does not advertise the S256 code challenge method`);
	// What the resource says it needs, plus `offline_access` when the authorization server offers
	// it. MCP puts that scope on the client's side of the line — a refresh token is the client's
	// requirement, not the resource's — so a client asks for it on its own authority and must not
	// depend on finding it in the resource's document, whether or not a given one lists it.
	const resourceScopes = (pr.scopes_supported as string[] | undefined) ?? [];
	const asScopes = (meta.scopes_supported as string[] | undefined) ?? [];
	const scopes = new Set(resourceScopes);
	if (asScopes.includes("offline_access")) scopes.add("offline_access");

	return {
		resource: (pr.resource as string) ?? new URL(mcpUrl).origin,
		issuer: as,
		scope: [...scopes].join(" "),
		authorization_endpoint: requireSecureEndpoint(
			meta.authorization_endpoint,
			"authorization_endpoint"
		),
		token_endpoint: requireSecureEndpoint(meta.token_endpoint, "token_endpoint"),
		registration_endpoint: requireSecureEndpoint(
			meta.registration_endpoint,
			"registration_endpoint"
		),
		revocation_endpoint:
			meta.revocation_endpoint === undefined
				? undefined
				: requireSecureEndpoint(meta.revocation_endpoint, "revocation_endpoint")
	};
}

function pkce(): { verifier: string; challenge: string } {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	return { verifier, challenge };
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

interface CallbackServer {
	/** The `redirect_uri` to register and to send on the authorization request. */
	redirectUri: string;
	/** Resolves with the authorization code once state and issuer both check out. */
	code(expected: { state: string; issuer: string }): Promise<string>;
	close(): void;
}

// Bound to the loopback address explicitly: the default binds every interface, which would let
// anything that can route to this machine reach the callback during the login window.
async function startCallbackServer(): Promise<CallbackServer> {
	let settle: ((result: { code: string } | { error: Error }) => void) | undefined;
	let expected: { state: string; issuer: string } | undefined;

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", `http://${CALLBACK_HOST}`);
		// Requests to any other path come from something else on the machine (a browser probing
		// for a favicon, a port scan). They get an answer and the server keeps waiting, so a stray
		// request cannot end the login.
		if (url.pathname !== CALLBACK_PATH) {
			res.writeHead(404).end();
			return;
		}

		const params = url.searchParams;
		const code = params.get("code");
		const failure = ((): Error | null => {
			if (!code) return new Error(params.get("error_description") ?? "No code received");
			// `state` is this client's CSRF binding, and RFC 9207's `iss` is the mix-up defence.
			// Both are checked before anything is reported as successful, so the page a user reads
			// never claims more than what was verified.
			if (params.get("state") !== expected?.state)
				return new Error("the answer does not match this login request");
			const iss = params.get("iss");
			if (iss !== expected?.issuer)
				return new Error(
					`iss mismatch: callback "${iss}" != authorization server "${expected?.issuer}"`
				);
			return null;
		})();

		const msg = failure
			? `Login failed: ${failure.message}. Run the login command again.`
			: "You are signed in. You can close this tab.";
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
			// The URL carries an authorization code, so keep it out of caches and out of the
			// Referer of anything this page might reach.
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer"
		});
		res.end(
			`<html><body style="font-family:sans-serif;padding:2rem">${escapeHtml(msg)}</body></html>`
		);
		settle?.(failure ? { error: failure } : { code: code as string });
	});

	const port = await new Promise<number>((resolvePort, rejectPort) => {
		server.once("error", rejectPort);
		// Port 0 asks the OS for a free ephemeral port (RFC 8252, section 7.3).
		server.listen(0, CALLBACK_HOST, () => {
			const address = server.address();
			if (address === null || typeof address === "string") {
				rejectPort(new Error("callback server did not bind a TCP port"));
				return;
			}
			resolvePort(address.port);
		});
	});

	const close = () => {
		server.closeAllConnections();
		server.close();
	};

	return {
		redirectUri: registeredCallbackUri(port),
		close,
		code: (want) =>
			new Promise<string>((resolveCode, rejectCode) => {
				expected = want;
				const timeout = setTimeout(() => {
					close();
					rejectCode(new Error("Login timed out after 2 minutes"));
				}, 120_000);
				settle = (result) => {
					clearTimeout(timeout);
					close();
					if ("code" in result) resolveCode(result.code);
					else rejectCode(result.error);
				};
			})
	};
}

// RFC 7591. `scope` is sent explicitly so the registration records what this client will
// actually ask for, rather than inheriting whatever the server's default happens to be.
function registerClient(
	as: AuthServer,
	redirectUri: string
): Promise<{ client_id: string; client_secret?: string }> {
	const origin = new URL(as.registration_endpoint).origin;
	return fetchJson(as.registration_endpoint, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: origin, ...extraHeaders() },
		body: JSON.stringify({
			client_name: "Reduck CLI",
			redirect_uris: [redirectUri],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			scope: as.scope
		})
	}).then((reg) => ({
		client_id: reg.client_id as string,
		client_secret: reg.client_secret as string | undefined
	}));
}

// A token request, for either grant. The RFC 8707 `resource` is what binds the issued token to
// one resource, so it is never omitted: without it an authorization server is free to issue a
// token no resource server can verify as its own.
async function requestToken(
	as: AuthServer,
	auth: Auth,
	resource: string,
	grant: Record<string, string>
): Promise<{ access_token: string; refresh_token?: string; expires_in: number }> {
	const body = new URLSearchParams({
		...grant,
		client_id: auth.client_id!,
		resource,
		...(auth.client_secret ? { client_secret: auth.client_secret } : {})
	});
	return (await fetchJson(as.token_endpoint, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Origin: new URL(as.token_endpoint).origin,
			...extraHeaders()
		},
		body
	})) as { access_token: string; refresh_token?: string; expires_in: number };
}

const storeToken = (
	mcpUrl: string,
	auth: Auth,
	resource: string,
	tok: { access_token: string; refresh_token?: string; expires_in: number }
): Auth => {
	const updated: Auth = {
		...auth,
		// Rotated on every use for a public client (OAuth 2.1, section 4.3.1), so the response's
		// refresh token replaces the stored one whenever it carries a new one.
		...(tok.refresh_token ? { refresh_token: tok.refresh_token } : {}),
		tokens: {
			...auth.tokens,
			[resource]: {
				access_token: tok.access_token,
				expires_at: Date.now() + tok.expires_in * 1000
			}
		}
	};
	writeAuth(mcpUrl, updated);
	return updated;
};

export async function login(mcpUrl: string, appUrl: string): Promise<void> {
	const as = await discover(mcpUrl);

	// Claim the port before registering, so the registration and the authorization request name the
	// same `redirect_uri`. A reused registration from an earlier login carries an older port, which
	// the authorization server ignores for a loopback host (RFC 8252, section 7.3).
	const callback = await startCallbackServer();
	try {
		// Reuse the registration when there is one AND it still covers what we are about to ask
		// for. A public client's registration is durable, so re-registering on every login writes
		// a new row on the authorization server each time — but a registration made before a scope
		// existed cannot be used to request it, and reusing one is how a login that was working
		// yesterday starts refusing today.
		const existing = readAuth(mcpUrl);
		const reusable = existing.client_id && existing.scope === as.scope;
		const registered = reusable
			? { client_id: existing.client_id!, client_secret: existing.client_secret }
			: await registerClient(as, callback.redirectUri);

		const { verifier, challenge } = pkce();
		const state = randomBytes(16).toString("hex");
		const params = new URLSearchParams({
			client_id: registered.client_id,
			redirect_uri: callback.redirectUri,
			response_type: "code",
			scope: as.scope,
			resource: as.resource,
			code_challenge: challenge,
			code_challenge_method: "S256",
			state
		});
		// The app's API is a second resource of this authorization server, and a refresh token
		// mints tokens only for the resources its authorization named (RFC 8707). Naming the app
		// here is what lets `getToken` reach it later without another sign-in. Only when the app is
		// on the authorization server's origin: this server issues no token for an app elsewhere,
		// and an unknown resource fails the whole authorization.
		if (new URL(appUrl).origin === new URL(as.issuer).origin) params.append("resource", appUrl);
		// A browser leg cannot carry a header: what the environment adds goes into the URL.
		const extra = extraAuthParams();
		for (const [k, v] of Object.entries(extra)) params.set(k, v);
		const authUrl = `${as.authorization_endpoint}?${params}`;

		console.error("Opening your browser for authentication…");
		openBrowser(authUrl);
		// The values the environment added can be secrets: the copy-paste fallback hides them.
		console.error(
			`\nIf the browser didn't open:\n  ${redact(authUrl, Object.values(extra))}\n`
		);

		// State and RFC 9207 `iss` are both verified inside the callback server, before it reports
		// success to the user.
		const code = await callback.code({ state, issuer: as.issuer });

		const auth: Auth = {
			client_id: registered.client_id,
			client_secret: registered.client_secret,
			scope: as.scope
		};
		const tok = await requestToken(as, auth, as.resource, {
			grant_type: "authorization_code",
			code,
			redirect_uri: callback.redirectUri,
			code_verifier: verifier
		});
		storeToken(mcpUrl, auth, as.resource, tok);
		console.error("Signed in.");
	} finally {
		callback.close();
	}
}

async function refresh(auth: Auth, mcpUrl: string, resource: string): Promise<Auth> {
	const as = await discover(mcpUrl);
	const tok = await requestToken(as, auth, resource, {
		grant_type: "refresh_token",
		refresh_token: auth.refresh_token!
	}).catch(() => {
		throw new Error("You are signed out. Run `npx @reduck-ai/cli@latest login`.");
	});
	return storeToken(mcpUrl, auth, resource, tok);
}

// An access token for `resource`, refreshed on demand. `resource` defaults to the MCP server's
// own identifier; another resource the login authorized is reached by naming it, and gets its own
// token from the same refresh token — one login, no extra consent.
async function getToken(mcpUrl: string, resource = new URL(mcpUrl).origin): Promise<string> {
	const fresh = (a: Auth) => {
		const stored = a.tokens?.[resource];
		return stored && Date.now() < stored.expires_at - 30_000 ? stored.access_token : undefined;
	};

	let auth = readAuth(mcpUrl);
	if (!auth.refresh_token && !auth.tokens) {
		console.error(`error: ${LOGIN_HINT}`);
		process.exit(1);
	}
	const current = fresh(auth);
	if (current) return current;

	// Expired, or never held for this resource. Under concurrent CLI processes sharing one
	// config file, the single-use refresh token is rotated by the first winner; every other
	// process sees invalid_grant. Loop: on each failure, back off and re-read the file — the
	// winner may not have written back yet (its HTTP response is still in flight while losers
	// already got their 400). A fresh access token means someone else refreshed for us; a newer
	// refresh token means we can retry ourselves. Give up after several attempts with no progress.
	try {
		auth = await refresh(auth, mcpUrl, resource);
	} catch (e) {
		// Back off so the winning process has time to receive its response and write the
		// config before we re-read.
		await new Promise((r) => setTimeout(r, 150));
		const reread = readAuth(mcpUrl);
		const raced = fresh(reread);
		if (raced) return raced;
		throw e;
	}
	const token = auth.tokens?.[resource]?.access_token;
	if (!token) throw new Error(`no access token issued for "${resource}"`);
	return token;
}

// An API key (REDUCK_API_KEY) short-circuits OAuth entirely — the MCP and the app
// both accept it as x-api-key.
// The credential for one resource. An access token names the single resource it was issued
// for, so which resource is asked for here is the whole difference between the header the MCP
// accepts and the one the app accepts; both are minted from the same refresh token, so naming
// a second one costs no further sign-in. An API key names no resource and is accepted by both.
export async function resourceAuth(resource: string): Promise<Record<string, string>> {
	const apiKey = process.env.REDUCK_API_KEY?.trim();
	if (apiKey) return { "x-api-key": apiKey };
	return { Authorization: `Bearer ${await getToken(mcpTarget(), resource)}` };
}
// Revokes the refresh token where the server allows it, then forgets the origin's credentials.
export async function logout(mcpUrl: string): Promise<void> {
	const auth = readAuth(mcpUrl);

	// RFC 7009. Revoking the refresh token is what actually ends the grant — dropping the
	// local file alone would leave it usable until it expires. A public client authenticates
	// with `client_id` alone, and the endpoint answers 200 even for an already-invalid token,
	// so a failure here means the server could not be reached: say so rather than imply a
	// revocation that did not happen, and clear the local state regardless.
	//
	// Time-boxed because logging out must not hang on an unreachable network.
	if (auth.refresh_token && auth.client_id) {
		try {
			const signal = AbortSignal.timeout(5_000);
			const as = await discover(mcpUrl, signal);
			if (!as.revocation_endpoint) throw new Error("no revocation_endpoint advertised");
			const res = await fetch(as.revocation_endpoint, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					...extraHeaders()
				},
				body: new URLSearchParams({
					token: auth.refresh_token,
					token_type_hint: "refresh_token",
					client_id: auth.client_id,
					...(auth.client_secret ? { client_secret: auth.client_secret } : {})
				}),
				signal
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
		} catch (e) {
			console.error(
				`Warning: could not revoke the refresh token server-side (${e instanceof Error ? e.message : e}). It stays valid until it expires.`
			);
		}
	}

	const config = readConfig();
	if (config.servers) delete config.servers[new URL(mcpUrl).origin];
	writeConfig(config);
	console.error("Logged out.");
}
