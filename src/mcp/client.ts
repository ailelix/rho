/**
 * One short-lived MCP client for code that has no agent session, such as a watch's gate. It reuses the
 * transport wrapper the session extension uses, so stdio environments are filtered, `${VAR}` and
 * `!command` values are resolved against `.env`, and an auth provider gets the same chance as there.
 */
import { McpClient, type AuthProvider } from "@earendil-works/pi-mcp";
import type { LoadedMcpConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";
import { McpStatusTracker } from "./transport.ts";

export interface OpenedMcpClient {
  client: McpClient;
  /** Closes the transport and releases the tracker's retry timer. */
  close(): Promise<void>;
}

export interface OpenMcpClientOptions {
  cwd: string;
  /** The `.env` to merge over the process environment, as a session does. */
  envFile?: string;
  env?: Record<string, string | undefined>;
  authProvider?: AuthProvider;
  /** Timeout for each request made through the client. */
  requestTimeoutMs?: number;
}

/**
 * Opens a client to one configured server. The caller owns it and must close it. A connect failure is
 * thrown; a watch turns that into a failed gate.
 */
export async function openMcpClient(entry: McpServerEntry, o: OpenMcpClientOptions): Promise<OpenedMcpClient> {
  const tracker = new McpStatusTracker({ ...(o.envFile ? { envFile: o.envFile } : {}), ...(o.env ? { env: o.env } : {}) });
  const loaded: LoadedMcpConfig = { servers: [entry], errors: [] };
  tracker.beginSession(loaded);
  const transport = tracker.wrapTransport(entry, o.cwd, o.authProvider);
  const client = new McpClient({
    name: "rho-watch",
    version: "0.0.0",
    ...(o.requestTimeoutMs !== undefined ? { requestTimeoutMs: o.requestTimeoutMs } : {}),
  });
  try {
    await client.connect(transport);
  } catch (e) {
    await client.close().catch(() => {});
    tracker.dispose();
    throw e;
  }
  return {
    client,
    close: async () => {
      await client.close().catch(() => {});
      tracker.dispose();
    },
  };
}
