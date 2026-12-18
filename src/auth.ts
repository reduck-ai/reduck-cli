import { createServer } from "node:http";
import * as o from "oauth4webapi";
import { readAuth, readConfig, writeAuth, writeConfig, type Auth } from "./config.js";
import { LOGIN_HINT } from "./errors.js";
import { extraAuthParams, extraHeaders } from "./extra.js";
import { openBrowser } from "./open.js";
import { mcpTarget } from "./targets.js";

// An OAuth 2.1 client for the MCP authorization specification: discover the resource, discover its
// authorization server, register, then authorization code + PKCE with RFC 8707 `resource`s. The
// protocol steps and the validation of every answer are oauth4webapi's; what this file adds is what
// the MCP specification asks of a client on top of them.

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

interface Discovered {
	as: o.AuthorizationServer;
	/** The resource the login is for: the MCP. */
	resource: string;
	scope: string;
	/** Every endpoint is on this machine: the local stack, reached over plain http. */
	loopback: boolean;
}

const LOOPBACK_HOSTS = ["127.0.0.1", "::1", "[::1]", "localhost"];
const isLoopback = (url: string | undefined): boolean =>
	url === undefined || LOOPBACK_HOSTS.includes(new URL(url).hostname);

// The options of every request to the authorization server.
// - OAuth 2.1 (section 1.5) and the MCP specification require TLS, which oauth4webapi enforces; the
//   local stack, which never leaves the machine, is the one exemption. The library marks that
//   option deprecated only to flag it as meant for local development, which is this use.
// - Better Auth refuses a POST without the `Origin` of its own site.
// - REDUCK_EXTRA_HEADERS goes through `customFetch`, after the library's own checks: a gateway
//   often wants an `Authorization` of its own, a header name the library refuses in `headers`.
const requestOptions = (d: Discovered, endpoint: string | undefined, signal?: AbortSignal) => ({
	headers: Object.fromEntries(endpoint ? [["Origin", new URL(endpoint).origin]] : []),
	signal,
	[o.allowInsecureRequests]: d.loopback,
	[o.customFetch]: (url: string, init: { headers: Record<string, string> } & RequestInit) =>
		fetch(url, { ...init, headers: { ...init.headers, ...extraHeaders() } })
});

// A client registered without a secret authenticates with its id alone.
const clientAuth = (client: o.Client): o.ClientAuth =>
	typeof client.client_secret === "string" ? o.ClientSecretPost(client.client_secret) : o.None();

const clientOf = (auth: Auth): o.Client => ({
	client_id: auth.client_id ?? "",
	...(auth.client_secret ? { client_secret: auth.client_secret } : {})
});

// MCP: probe the endpoint unauthenticated and use the resource_metadata URL from the
// WWW-Authenticate challenge when present; otherwise fall back to the RFC 9728 well-known URL.
const redact = (url: string, secrets: string[]): string =>
	secrets.reduce(
		(u, v) => (v ? u.replaceAll(encodeURIComponent(v), "***").replaceAll(v, "***") : u),
		url
	);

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

// MCP: try the well-known endpoints in priority order and accept the first whose issuer
// round-trips (RFC 8414, section 3.3). A path-bearing issuer has three candidates (RFC 8414 OAuth
// path-insertion, OIDC path-insertion, then OIDC path-appending); a path-less issuer has the two
// root variants. oauth4webapi computes one of them per call, so the list is built here and each
// answer goes through its validation.
async function authorizationServer(
	issuer: string,
	signal?: AbortSignal
): Promise<o.AuthorizationServer> {
	const issuerUrl = new URL(issuer);
	const path = issuerUrl.pathname.replace(/\/$/, "");
	const wk = "/.well-known";
	const candidates = path
		? [
				`${issuerUrl.origin}${wk}/oauth-authorization-server${path}`,
				`${issuerUrl.origin}${wk}/openid-configuration${path}`,
				`${issuerUrl.origin}${path}${wk}/openid-configuration`
			]
		: [
				`${issuerUrl.origin}${wk}/oauth-authorization-server`,
				`${issuerUrl.origin}${wk}/openid-configuration`
			];
	for (const url of candidates) {
		try {
			const res = await fetch(url, { headers: extraHeaders(), signal });
			return await o.processDiscoveryResponse(issuerUrl, res);
		} catch {
			// not this candidate: try the next one
		}
	}
	throw new Error(
		`no authorization server metadata with matching issuer for "${issuer}". If the server needs a header of its own, set REDUCK_EXTRA_HEADERS, or use an API key (REDUCK_API_KEY).`
	);
}

// The MCP's authorization server and the resource and scopes it expects (RFC 9728, then RFC 8414).
// The resource indicator is what stamps the token's audience to this MCP.
async function discover(mcpUrl: string, signal?: AbortSignal): Promise<Discovered> {
	const resourceId = new URL(new URL(mcpUrl).origin);
	const prm = await o.processResourceDiscoveryResponse(
		resourceId,
		await fetch(await resourceMetadataUrl(mcpUrl, signal), { signal })
	);
	const issuer = prm.authorization_servers?.[0];
	if (!issuer) throw new Error(`${mcpUrl} advertises no authorization server`);
	const as = await authorizationServer(issuer, signal);
	// PKCE support is not otherwise discoverable, so a client must refuse to proceed when the
	// authorization server does not advertise S256 (MCP authorization, "Authorization Code
	// Protection").
	if (!as.code_challenge_methods_supported?.includes("S256"))
		throw new Error(`"${issuer}" does not advertise the S256 code challenge method`);
	// What the resource says it needs, plus `offline_access` when the authorization server offers
	// it. MCP puts that scope on the client's side of the line — a refresh token is the client's
	// requirement, not the resource's — so a client asks for it on its own authority.
	const scopes = new Set(prm.scopes_supported ?? []);
	if (as.scopes_supported?.includes("offline_access")) scopes.add("offline_access");
	const endpoints = [
		as.authorization_endpoint,
		as.token_endpoint,
		as.registration_endpoint,
		as.revocation_endpoint
	];
	return {
		// Reduck's authorization server always answers with RFC 9207's `iss`. Saying so makes its
		// absence a failure, so a mix-up cannot pass as an older server.
		as: { ...as, authorization_response_iss_parameter_supported: true },
		// The origin, as the stored tokens are keyed: the library accepts a `resource` that differs
		// from it by a trailing slash.
		resource: resourceId.origin,
		scope: [...scopes].join(" "),
		loopback: isLoopback(issuer) && endpoints.every(isLoopback)
	};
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
	/** Resolves with the authorization response once `validate` accepts it. */
	response(validate: (params: URLSearchParams) => URLSearchParams): Promise<URLSearchParams>;
	close(): void;
}

// What the browser page says when the authorization response is refused.
function refusalOf(error: unknown): string {
	if (error instanceof o.AuthorizationResponseError)
		return error.error_description ?? error.error;
	return "the answer of the server could not be verified";
}

// Bound to the loopback address explicitly: the default binds every interface, which would let
// anything that can route to this machine reach the callback during the login window.
async function startCallbackServer(): Promise<CallbackServer> {
	let settle: ((result: { params: URLSearchParams } | { error: Error }) => void) | undefined;
	let validate: ((params: URLSearchParams) => URLSearchParams) | undefined;

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", `http://${CALLBACK_HOST}`);
		// Requests to any other path come from something else on the machine (a browser probing
		// for a favicon, a port scan). They get an answer and the server keeps waiting, so a stray
		// request cannot end the login.
		if (url.pathname !== CALLBACK_PATH || !validate) {
			res.writeHead(404).end();
			return;
		}

		// `state` (this client's CSRF binding) and RFC 9207's `iss` (the mix-up defence) are checked
		// before anything is reported as successful, so the page a user reads never claims more
		// than what was verified.
		let result: { params: URLSearchParams } | { error: Error };
		try {
			result = { params: validate(url.searchParams) };
		} catch (e) {
			result = { error: new Error(refusalOf(e)) };
		}

		const msg =
			"error" in result
				? `Login failed: ${result.error.message.replace(/\.+$/, "")}. Run the login command again.`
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
		settle?.(result);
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
		response: (check) =>
			new Promise<URLSearchParams>((resolveResponse, rejectResponse) => {
				validate = check;
				const timeout = setTimeout(() => {
					close();
					rejectResponse(new Error("Login timed out after 2 minutes"));
				}, 120_000);
				settle = (result) => {
					clearTimeout(timeout);
					close();
					if ("params" in result) resolveResponse(result.params);
					else rejectResponse(result.error);
				};
			})
	};
}

// RFC 7591. `scope` is sent explicitly so the registration records what this client will
// actually ask for, rather than inheriting whatever the server's default happens to be.
async function registerClient(d: Discovered, redirectUri: string): Promise<o.Client> {
	const res = await o.dynamicClientRegistrationRequest(
		d.as,
		{
			client_name: "Reduck CLI",
			redirect_uris: [redirectUri],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			scope: d.scope
		},
		requestOptions(d, d.as.registration_endpoint)
	);
	return o.processDynamicClientRegistrationResponse(res);
}

// Keeps the tokens of an answer the library has validated. A public client's refresh token is
// rotated on every use (OAuth 2.1, section 4.3.1), so a new one replaces the stored one. An answer
// with no `expires_in` gives a token of unknown lifetime: it is used once, then refreshed.
const storeToken = (
	mcpUrl: string,
	auth: Auth,
	resource: string,
	tok: o.TokenEndpointResponse
): Auth => {
	const updated: Auth = {
		...auth,
		...(tok.refresh_token ? { refresh_token: tok.refresh_token } : {}),
		tokens: {
			...auth.tokens,
			[resource]: {
				access_token: tok.access_token,
				expires_at: Date.now() + (tok.expires_in ?? 0) * 1000
			}
		}
	};
	writeAuth(mcpUrl, updated);
	return updated;
};

export async function login(mcpUrl: string, appUrl: string): Promise<void> {
	const d = await discover(mcpUrl);
	// The browser opens this endpoint itself, so the TLS rule the library applies to its own
	// requests is applied here.
	const authorizationEndpoint = d.as.authorization_endpoint;
	if (!authorizationEndpoint)
		throw new Error(`"${d.as.issuer}" advertises no authorization_endpoint`);
	if (!d.loopback && new URL(authorizationEndpoint).protocol !== "https:")
		throw new Error(
			`authorization_endpoint "${authorizationEndpoint}" is not https. Refusing to run OAuth over an unencrypted connection.`
		);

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
		const client: o.Client =
			existing.client_id && existing.scope === d.scope
				? clientOf(existing)
				: await registerClient(d, callback.redirectUri);

		const verifier = o.generateRandomCodeVerifier();
		const state = o.generateRandomState();
		const params = new URLSearchParams({
			client_id: client.client_id,
			redirect_uri: callback.redirectUri,
			response_type: "code",
			scope: d.scope,
			resource: d.resource,
			code_challenge: await o.calculatePKCECodeChallenge(verifier),
			code_challenge_method: "S256",
			state
		});
		// The app's API is a second resource of this authorization server, and a refresh token
		// mints tokens only for the resources its authorization named (RFC 8707). Naming the app
		// here is what lets `getToken` reach it later without another sign-in. Only when the app is
		// on the authorization server's origin: this server issues no token for an app elsewhere,
		// and an unknown resource fails the whole authorization.
		if (new URL(appUrl).origin === new URL(d.as.issuer).origin)
			params.append("resource", appUrl);
		// A browser leg cannot carry a header: what the environment adds goes into the URL.
		const extra = extraAuthParams();
		for (const [k, v] of Object.entries(extra)) params.set(k, v);
		const authUrl = `${authorizationEndpoint}?${params}`;

		console.error("Opening your browser to sign in…");
		openBrowser(authUrl);
		// The values the environment added can be secrets: the copy-paste fallback hides them.
		console.error(
			`\nIf the browser didn't open:\n  ${redact(authUrl, Object.values(extra))}\n`
		);

		const response = await callback.response((answer) =>
			o.validateAuthResponse(d.as, client, answer, state)
		);
		const tok = await o.processAuthorizationCodeResponse(
			d.as,
			client,
			await o.authorizationCodeGrantRequest(
				d.as,
				client,
				clientAuth(client),
				response,
				callback.redirectUri,
				verifier,
				{
					...requestOptions(d, d.as.token_endpoint),
					additionalParameters: { resource: d.resource }
				}
			)
		);
		const auth: Auth = {
			client_id: client.client_id,
			...(typeof client.client_secret === "string"
				? { client_secret: client.client_secret }
				: {}),
			scope: d.scope
		};
		storeToken(mcpUrl, auth, d.resource, tok);
		console.error("Signed in.");
	} finally {
		callback.close();
	}
}

// A refused refresh token (`invalid_grant`) is a sign-out; any other failure (the network, the
// server) is reported as it is, so a user is not sent to sign in again for nothing.
async function refresh(auth: Auth, mcpUrl: string, resource: string): Promise<Auth> {
	if (!auth.refresh_token || !auth.client_id)
		throw new Error("You are signed out. Run `npx @reduck-ai/cli@latest login`.");
	const d = await discover(mcpUrl);
	const client = clientOf(auth);
	try {
		const tok = await o.processRefreshTokenResponse(
			d.as,
			client,
			await o.refreshTokenGrantRequest(d.as, client, clientAuth(client), auth.refresh_token, {
				...requestOptions(d, d.as.token_endpoint),
				additionalParameters: { resource }
			})
		);
		return storeToken(mcpUrl, auth, resource, tok);
	} catch (e) {
		if (e instanceof o.ResponseBodyError && e.error === "invalid_grant")
			throw new Error("You are signed out. Run `npx @reduck-ai/cli@latest login`.");
		if (e instanceof o.ResponseBodyError)
			throw new Error(
				`the sign-in server refused to refresh the token: ${e.error_description ?? e.error}`
			);
		throw e;
	}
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
	// process sees invalid_grant. On a failure, back off once and re-read the file: a fresh access
	// token there means another process refreshed for us.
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
	// local file alone would leave it usable until it expires. The endpoint answers 200 even for
	// an already-invalid token, so a failure here means the server could not be reached: say so
	// rather than imply a revocation that did not happen, and clear the local state regardless.
	//
	// Time-boxed because logging out must not hang on an unreachable network.
	if (auth.refresh_token && auth.client_id) {
		try {
			const signal = AbortSignal.timeout(5_000);
			const d = await discover(mcpUrl, signal);
			const client = clientOf(auth);
			await o.processRevocationResponse(
				await o.revocationRequest(d.as, client, clientAuth(client), auth.refresh_token, {
					...requestOptions(d, undefined, signal),
					additionalParameters: { token_type_hint: "refresh_token" }
				})
			);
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
