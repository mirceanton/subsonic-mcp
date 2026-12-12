import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { SubsonicClient, SubsonicError } from "./subsonic/client.js";
import { registerAnnotationTools } from "./tools/annotation.js";
import { registerCoreTools } from "./tools/core.js";
import { registerPlaylistTools } from "./tools/playlists.js";
import { registerSmartTools } from "./tools/smart.js";
import { startHttpServer } from "./transport/http.js";
import { SERVER_VERSION } from "./version.js";

const SERVER_NAME = "subsonic-mcp";

export async function main(args: string[] = process.argv): Promise<void> {
  if (args.includes("--smoke")) {
    await smokeTest();
    return;
  }
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "subsonic-mcp — MCP server for any OpenSubsonic/Subsonic server (Navidrome, Gonic, Airsonic, …).",
        "",
        "Usage:",
        "  subsonic-mcp              stdio server (default)",
        "  subsonic-mcp --transport http    stateless HTTP server",
        "",
        "Configuration (environment variables):",
        "  SUBSONIC_URL / NAVIDROME_URL   Server base URL, e.g. http://localhost:4533",
        "  SUBSONIC_USER / NAVIDROME_USER Username (not needed with apiKey)",
        "  SUBSONIC_PASSWORD              Password (or prefixed with enc: for hex-encoded)",
        "  SUBSONIC_TOKEN + SUBSONIC_SALT Token auth instead of password",
        "  SUBSONIC_API_KEY / NAVIDROME_API_KEY   OpenSubsonic API key (Navidrome issues nds_… keys) — no username needed",
        "  SUBSONIC_CLIENT                Client name (default: subsonic-mcp)",
        "  SUBSONIC_VERSION               API version (default: 1.16.1)",
        "",
        "HTTP transport (--transport http):",
        "  MCP_HTTP_PORT                  Port (default 8080)",
        "  MCP_HTTP_HOST                  Bind address (default 0.0.0.0)",
        "  SUBSONIC_URL / NAVIDROME_URL   Required — server base URL",
        "  Authentication via Authorization: Bearer <apiKey> on every POST /mcp",
        "",
        "Run --smoke to verify connectivity against a live server.",
      ].join("\n")
    );
    return;
  }

  const transportArg = args.includes("--transport")
    ? args[args.indexOf("--transport") + 1]
    : process.env.MCP_TRANSPORT;

  if (transportArg === "http") {
    await startHttpMode();
    return;
  }

  await startStdioMode();
}

async function startStdioMode(): Promise<void> {
  const config = loadConfig();
  const client = new SubsonicClient(config);
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerCoreTools(server, client);
  registerPlaylistTools(server, client);
  registerAnnotationTools(server, client);
  registerSmartTools(server, client);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function startHttpMode(): Promise<void> {
  const serverUrl = process.env.SUBSONIC_URL ?? process.env.NAVIDROME_URL;
  if (!serverUrl) {
    process.stderr.write("[subsonic-mcp] SUBSONIC_URL (or NAVIDROME_URL) is required in HTTP mode.\n");
    process.exit(1);
  }

  const port = parseInt(process.env.MCP_HTTP_PORT ?? "8080", 10);
  const host = process.env.MCP_HTTP_HOST ?? "0.0.0.0";

  await startHttpServer({ baseUrl: serverUrl.replace(/\/+$/, ""), port, host });

  // Keep the process alive (server is listening in the background).
  await new Promise(() => {});
}

async function smokeTest(): Promise<void> {
  const config = loadConfig();
  const client = new SubsonicClient(config);
  try {
    const res = await client.ping();
    process.stdout.write(
      `Connected to ${config.baseUrl} as ${config.username || "(apiKey)"} (server API version ${res.version})\n`
    );
  } catch (err) {
    if (err instanceof SubsonicError) {
      process.stderr.write(`FAILED: ${err.message} (code=${err.code ?? "n/a"})\n`);
    } else {
      process.stderr.write(`FAILED: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(`[subsonic-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}