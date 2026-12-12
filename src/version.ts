import { readFileSync } from "node:fs";

/**
 * The version this server reports (/health, MCP serverInfo, stdio banner): one source of truth.
 * Releases are cut from git tags and package.json is not bumped, so the Docker build passes the tag's version in
 * as APP_VERSION. Without it (local runs) fall back to package.json's version, then to "dev".
 */
export function resolveVersion(env: NodeJS.ProcessEnv = process.env, readPackageJson: () => string = defaultRead): string {
  const fromEnv = env.APP_VERSION?.trim().replace(/^v/, "");
  if (fromEnv) return fromEnv;
  try {
    const v = (JSON.parse(readPackageJson()) as { version?: unknown }).version;
    if (typeof v === "string" && v) return v;
  } catch {
    // fall through
  }
  return "dev";
}

function defaultRead(): string {
  return readFileSync(new URL("../package.json", import.meta.url), "utf8");
}

export const SERVER_VERSION = resolveVersion();
