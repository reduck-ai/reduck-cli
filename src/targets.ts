// The servers the CLI talks to: production unless a variable names another.

const DEFAULT_APP_URL = "https://reduck.ai";

export const appTarget = (): string =>
	(process.env.REDUCK_APP_URL ?? DEFAULT_APP_URL).replace(/\/+$/, "");

// Default: the hosted MCP. REDUCK_MCP_URL points at any other MCP server. Auth
// state is per-origin, so switching targets never disturbs another origin's login.

const DEFAULT_MCP_URL = "https://mcp.reduck.ai";

export const mcpTarget = (): string => process.env.REDUCK_MCP_URL?.trim() || DEFAULT_MCP_URL;
