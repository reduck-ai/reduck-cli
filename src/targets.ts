// The servers the CLI talks to: production unless a variable names another.

const DEFAULT_APP_URL = "https://reduck.ai";
const DEFAULT_MCP_URL = "https://mcp.reduck.ai";

// The REST API. It is also the RFC 8707 resource a token is asked for: a token issued for the MCP
// is not accepted there.
export const appTarget = (): string =>
	(process.env.REDUCK_APP_URL ?? DEFAULT_APP_URL).replace(/\/+$/, "");

// The MCP, whose metadata names the authorization server. Credentials are kept per MCP origin, so
// pointing at another one never disturbs the login of the first.
export const mcpTarget = (): string => process.env.REDUCK_MCP_URL?.trim() || DEFAULT_MCP_URL;
