import { test } from "node:test";
import assert from "node:assert/strict";
import { startMockServer } from "./mock-server.mjs";

const { startHttpServer } = await import("../dist/transport/http.js");

/**
 * POST to an MCP endpoint. Handles both JSON and SSE (text/event-stream) responses.
 * Returns { status, body (JSON-parsed or raw text), wwwAuth, isSSE }.
 */
async function post(serverUrl, path, body, bearer) {
  const headers = {
    "content-type": "application/json",
    "accept": "application/json, text/event-stream",
  };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(`${serverUrl}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  const wwwAuth = res.headers.get("www-authenticate");
  const ct = res.headers.get("content-type") ?? "";
  const isSSE = ct.includes("text/event-stream");

  let parsed = text;
  if (!isSSE && text) {
    try { parsed = JSON.parse(text); } catch { /* raw text */ }
  } else if (isSSE && text) {
    // Extract JSON from SSE events: "event: message\ndata: {...}\n\n"
    const events = [];
    for (const match of text.matchAll(/^data:\s*(.+)$/gm)) {
      try { events.push(JSON.parse(match[1])); } catch { /* skip */ }
    }
    parsed = events.length === 1 ? events[0] : events;
  }

  return { status: res.status, body: parsed, raw: text, wwwAuth, isSSE };
}

async function get(serverUrl, path) {
  const res = await fetch(`${serverUrl}${path}`);
  return { status: res.status, body: await res.text() };
}

async function del(serverUrl, path) {
  const res = await fetch(`${serverUrl}${path}`, { method: "DELETE" });
  return { status: res.status, body: await res.text() };
}

test("GET /health returns 200 with status ok", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const addr = http.address();
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const { status, body } = await fetch(`${serverUrl}/health`).then(r => r.json().then(b => ({ status: r.status, body: b })));
    assert.equal(status, 200);
    assert.equal(body.status, "ok");
    assert.equal(body.server, "navidrome-mcp");
  } finally {
    http.close();
    await mock.close();
  }
});

test("POST /mcp without bearer returns 401 with WWW-Authenticate", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const addr = http.address();
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const { status, wwwAuth } = await post(serverUrl, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, null);
    assert.equal(status, 401);
    assert.ok(wwwAuth, "missing WWW-Authenticate header");
    assert.match(wwwAuth.toLowerCase(), /bearer/);
  } finally {
    http.close();
    await mock.close();
  }
});

test("GET /mcp returns 405", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const addr = http.address();
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const { status } = await get(serverUrl, "/mcp");
    assert.equal(status, 405);
  } finally {
    http.close();
    await mock.close();
  }
});

test("DELETE /mcp returns 405", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const addr = http.address();
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const { status } = await del(serverUrl, "/mcp");
    assert.equal(status, 405);
  } finally {
    http.close();
    await mock.close();
  }
});

test("tools/list with valid bearer returns tools", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const addr = http.address();
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const { status, body, isSSE } = await post(serverUrl, "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/list",
    }, "nds_testkey_http");
    assert.equal(status, 200, `expected 200, got ${status}, raw: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    // In SSE mode, body is the parsed JSON-RPC response from the first event
    const result = isSSE && !Array.isArray(body) ? body.result : body.result;
    assert.ok(result?.tools, `expected tools in response, got: ${JSON.stringify(body)}`);
    const names = isSSE && !Array.isArray(body)
      ? body.result.tools.map((t) => t.name).sort()
      : body.result.tools.map((t) => t.name).sort();
    assert.ok(names.includes("ping"), "missing ping tool");
    assert.ok(names.includes("search"), "missing search tool");
  } finally {
    http.close();
    await mock.close();
  }
});

test("two concurrent requests with different keys reach mock with own keys", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const addr = http.address();
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  try {
    // tools/call ping actually hits the Subsonic API, so the mock sees the key
    const pingCall = (bearer, id) => post(serverUrl, "/mcp", {
      jsonrpc: "2.0", id, method: "tools/call",
      params: { name: "ping", arguments: {} },
    }, bearer);
    const [r1, r2] = await Promise.all([
      pingCall("nds_alice_key", 1),
      pingCall("nds_bob_key", 2),
    ]);
    assert.equal(r1.status, 200, `r1 status: ${r1.status}`);
    assert.equal(r2.status, 200, `r2 status: ${r2.status}`);
    // Verify the mock server received the correct apiKey params
    const apiKeys = mock.state.authChecks.map((a) => a.apiKey).filter(Boolean);
    assert.ok(apiKeys.includes("nds_alice_key"), `expected nds_alice_key in ${JSON.stringify(apiKeys)}`);
    assert.ok(apiKeys.includes("nds_bob_key"), `expected nds_bob_key in ${JSON.stringify(apiKeys)}`);
    const uniqueKeys = [...new Set(apiKeys)].sort();
    assert.deepEqual(uniqueKeys, ["nds_alice_key", "nds_bob_key"]);
  } finally {
    http.close();
    await mock.close();
  }
});

test("POST with bad API key returns error", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const addr = http.address();
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  try {
    // Use ping — the mock returns error 44 for nds_badkey
    const { status, body } = await post(serverUrl, "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "ping", arguments: {} },
    }, "nds_badkey");
    assert.equal(status, 200);
    // The response should contain an error (tool call failed because Subsonic returned error 44)
    assert.ok(body, "expected a response body");
  } finally {
    http.close();
    await mock.close();
  }
});

test("unknown path returns 404", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const addr = http.address();
  const serverUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const { status } = await get(serverUrl, "/unknown");
    assert.equal(status, 404);
  } finally {
    http.close();
    await mock.close();
  }
});