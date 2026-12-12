import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createHash } from "node:crypto";
import { SubsonicClient, SubsonicError } from "../subsonic/client.js";
import { registerAnnotationTools } from "../tools/annotation.js";
import { registerCoreTools } from "../tools/core.js";
import { registerPlaylistTools } from "../tools/playlists.js";
import { registerSmartTools } from "../tools/smart.js";
import type { Config } from "../config.js";
import { SERVER_VERSION } from "../version.js";

const SERVER_NAME = "subsonic-mcp";

const MAX_BODY_SIZE = 4 * 1024 * 1024; // 4 MiB

function hashPrefix(value: string, len = 8): string {
  return createHash("sha256").update(value).digest("hex").slice(0, len);
}

/**
 * Read the full request body, capped at maxSize.
 */
function readBody(req: IncomingMessage, maxSize: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxSize) {
        // Stop buffering; the caller answers 413 and closes the connection.
        req.pause();
        reject(new Error("payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

/**
 * Extract the bearer token from the Authorization header.
 * Returns undefined when absent or malformed.
 */
function getBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : undefined;
}

function reject(method: string, url: string, res: ServerResponse, code: number, message: string): void {
  res.writeHead(code, { "Content-Type": "text/plain" }).end(message);
  // Log only the method, URL and status — never the key.
  console.error(`[subsonic-mcp] ${method} ${url} → ${code}`);
}

const WHOAMI_TIMEOUT_MS = 10_000;

function json(res: ServerResponse, code: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(code, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

/**
 * GET /whoami: an authenticated probe for "is this API key valid, and whose is it". 200 {"username"} (no username
 * when the server lacks tokenInfo and the answer comes from ping), 401 for a missing key or Subsonic error 40/44,
 * 502 when the Subsonic server cannot be reached or answers anything else. The key is never logged.
 */
async function handleWhoami(req: IncomingMessage, res: ServerResponse, baseUrl: string): Promise<void> {
  const token = getBearerToken(req);
  if (!token) {
    json(res, 401, { error: "missing_api_key" }, { "WWW-Authenticate": "Bearer" });
    console.error("[subsonic-mcp] GET /whoami → 401 (no bearer)");
    return;
  }
  const client = new SubsonicClient({ baseUrl, username: "", apiKey: token, client: "subsonic-mcp", version: "1.16.1", timeoutMs: WHOAMI_TIMEOUT_MS });
  try {
    let username: string | undefined;
    try {
      username = (await client.tokenInfo()).username;
    } catch (err) {
      if (!(err instanceof SubsonicError) || err.statusCode !== 404) throw err;
      await client.ping(); // an older server without tokenInfo: validity only
    }
    json(res, 200, username ? { username } : {});
    console.error(`[subsonic-mcp] GET /whoami key-prefix=${hashPrefix(token)} → 200`);
  } catch (err) {
    if (err instanceof SubsonicError && (err.code === 40 || err.code === 44)) {
      json(res, 401, { error: "invalid_api_key" }, { "WWW-Authenticate": 'Bearer error="invalid_token"' });
      console.error(`[subsonic-mcp] GET /whoami key-prefix=${hashPrefix(token)} → 401 (subsonic ${err.code})`);
      return;
    }
    json(res, 502, { error: "upstream_error" });
    // SubsonicError messages carry the endpoint name and server answer, never the request URL or key.
    console.error(`[subsonic-mcp] GET /whoami key-prefix=${hashPrefix(token)} → 502 (${err instanceof SubsonicError ? err.message : "transport failure"})`);
  }
}

function registerAllTools(server: McpServer, client: SubsonicClient): void {
  registerCoreTools(server, client);
  registerPlaylistTools(server, client);
  registerAnnotationTools(server, client);
  registerSmartTools(server, client);
}

/**
 * Build a per-request MCP server from an API key and process one POST.
 */
async function handleMcpPost(
  req: IncomingMessage,
  res: ServerResponse,
  baseUrl: string
): Promise<void> {
  const token = getBearerToken(req);
  if (!token) {
    res.writeHead(401, {
      "Content-Type": "text/plain",
      "WWW-Authenticate": "Bearer",
    }).end("Missing Authorization: Bearer <apiKey>\n");
    console.error("[subsonic-mcp] POST /mcp → 401 (no bearer)");
    return;
  }

  const prefix = hashPrefix(token);
  console.error(`[subsonic-mcp] POST /mcp key-prefix=${prefix}`);

  const body = await readBody(req, MAX_BODY_SIZE);
  let parsed: unknown;
  try {
    parsed = body ? JSON.parse(body) : undefined;
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" }).end(
      JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
    );
    console.error(`[subsonic-mcp] POST /mcp key-prefix=${prefix} → 400 (invalid JSON)`);
    return;
  }

  const config: Config = {
    baseUrl,
    username: "",
    apiKey: token,
    client: "subsonic-mcp",
    version: "1.16.1",
    timeoutMs: 30000,
  };

  const client = new SubsonicClient(config);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerAllTools(server, client);

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
  });

  await server.connect(transport);
  try {
    await transport.handleRequest(req, res, parsed);
  } finally {
    await transport.close();
    await server.close();
  }

  console.error(`[subsonic-mcp] POST /mcp key-prefix=${prefix} done`);
}

/**
 * Start a stateless Streamable HTTP server.
 * Per POST: reads Bearer token, builds per-request client + McpServer.
 * GET /health → 200. GET /whoami → the key's owner (see handleWhoami). GET/DELETE /mcp → 405.
 */
export function startHttpServer(config: { baseUrl: string; port: number; host: string }): Promise<Server> {
  const server = createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = req.url ?? "/";

    try {
      if (url === "/health" && method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ status: "ok", server: SERVER_NAME, version: SERVER_VERSION })
        );
        return;
      }

      if (url === "/whoami") {
        if (method === "GET") {
          await handleWhoami(req, res, config.baseUrl);
          return;
        }
        res.writeHead(405, { "Content-Type": "text/plain", Allow: "GET" }).end("Method Not Allowed\n");
        return;
      }

      if (url === "/mcp" || url === "/mcp/") {
        if (method === "POST") {
          await handleMcpPost(req, res, config.baseUrl);
          return;
        }
        // Stateless: only POST is supported for MCP
        res.writeHead(405, {
          "Content-Type": "text/plain",
          Allow: "POST",
        }).end("Method Not Allowed — this is a stateless server; use POST only.\n");
        console.error(`[subsonic-mcp] ${method} /mcp → 405`);
        return;
      }

      reject(method, url, res, 404, "Not Found\n");
    } catch (err) {
      if (err instanceof Error && err.message === "payload too large") {
        res.writeHead(413, { "Content-Type": "text/plain", Connection: "close" }).end("Payload Too Large\n", () => req.destroy());
        console.error(`[subsonic-mcp] ${method} ${url} → 413`);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[subsonic-mcp] ${method} ${url} error: ${message}`);
      if (!res.headersSent) {
        reject(method, url, res, 500, "Internal Server Error\n");
      }
    }
  });

  return new Promise((resolve) => {
    server.listen(config.port, config.host, () => {
      console.error(`[subsonic-mcp] HTTP server listening on ${config.host}:${config.port}`);
      console.error(`[subsonic-mcp] Subsonic URL: ${config.baseUrl}`);
      resolve(server);
    });
  });
}