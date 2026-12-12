import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { resolveVersion, SERVER_VERSION } = await import("../dist/version.js");
const pkg = createRequire(import.meta.url)("../package.json");
const read = () => JSON.stringify({ version: "9.9.9" });

test("APP_VERSION wins, with a leading v stripped", () => {
  assert.equal(resolveVersion({ APP_VERSION: "0.2.1" }, read), "0.2.1");
  assert.equal(resolveVersion({ APP_VERSION: "v0.2.1" }, read), "0.2.1");
});

test("an empty APP_VERSION falls back to package.json, then to dev", () => {
  assert.equal(resolveVersion({ APP_VERSION: "" }, read), "9.9.9");
  assert.equal(resolveVersion({}, read), "9.9.9");
  assert.equal(resolveVersion({}, () => { throw new Error("no file"); }), "dev");
  assert.equal(resolveVersion({}, () => "not json"), "dev");
});

test("the real package.json is readable when APP_VERSION is unset", () => {
  assert.equal(resolveVersion({}), pkg.version);
});

test("/health and the MCP serverInfo report APP_VERSION from the environment", async () => {
  const { spawn } = await import("node:child_process");
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ["dist/index.js", "--transport", "http"], {
    env: { ...process.env, APP_VERSION: "1.2.3", NAVIDROME_URL: "http://127.0.0.1:1", MCP_HTTP_PORT: String(port), MCP_HTTP_HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  try {
    let health;
    for (let i = 0; i < 50 && !health; i++) {
      try { health = await (await fetch(`http://127.0.0.1:${port}/health`)).json(); } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.equal(health?.version, "1.2.3");
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer nds_x" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
    });
    assert.match(await res.text(), /"version":"1\.2\.3"/);
  } finally {
    child.kill();
  }
});

test("in-process /health reports the resolved version", async () => {
  const { startMockServer } = await import("./mock-server.mjs");
  const { startHttpServer } = await import("../dist/transport/http.js");
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  try {
    const body = await (await fetch(`http://127.0.0.1:${http.address().port}/health`)).json();
    assert.equal(body.version, SERVER_VERSION);
  } finally {
    http.close();
    await mock.close();
  }
});
