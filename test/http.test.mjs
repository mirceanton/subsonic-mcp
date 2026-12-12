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

test("a rejected API key comes back as a clean tool error, not a crash", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const serverUrl = `http://127.0.0.1:${http.address().port}`;
  try {
    const { status, body } = await post(serverUrl, "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} },
    }, "nds_badkey");
    assert.equal(status, 200);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /Invalid API key/);
    assert.ok(!JSON.stringify(body).includes("nds_badkey"), "the key must not be echoed to the client");
  } finally {
    http.close();
    await mock.close();
  }
});

test("many interleaved requests each act as their own key (no shared state)", async () => {
  const mock = await startMockServer({
    // The mock answers get_user with the key it saw, so a response can be matched to its request.
    getUser: (params) => ({ "subsonic-response": { status: "ok", version: "1.16.1", user: { username: `user-of-${params.get("apiKey")}` } } }),
  });
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const serverUrl = `http://127.0.0.1:${http.address().port}`;
  try {
    const keys = Array.from({ length: 40 }, (_, i) => `nds_user${i % 8}_${i}`);
    const results = await Promise.all(keys.map((k, i) => post(serverUrl, "/mcp", {
      jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "get_user", arguments: {} },
    }, k)));
    results.forEach((r, i) => {
      assert.equal(r.status, 200);
      assert.equal(r.body.id, i);
      assert.equal(JSON.parse(r.body.result.content[0].text).username, `user-of-${keys[i]}`, `request ${i} answered for another key`);
    });
  } finally {
    http.close();
    await mock.close();
  }
});

test("malformed JSON is a 400 and an oversized body a 413", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const serverUrl = `http://127.0.0.1:${http.address().port}`;
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer nds_x" };
  try {
    const bad = await fetch(`${serverUrl}/mcp`, { method: "POST", headers, body: "{nope" });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, -32700);
    const big = await fetch(`${serverUrl}/mcp`, { method: "POST", headers, body: "a".repeat(5 * 1024 * 1024) }).catch((e) => e);
    // A reset connection is acceptable for a client that is still uploading; a response must be 413.
    if (big instanceof Response) assert.equal(big.status, 413);
    // The server is still healthy afterwards.
    assert.equal((await get(serverUrl, "/health")).status, 200);
  } finally {
    http.close();
    await mock.close();
  }
});

test("the API key never reaches the logs or the upstream URL", async () => {
  const mock = await startMockServer();
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  const serverUrl = `http://127.0.0.1:${http.address().port}`;
  const logged = [];
  const original = { error: console.error, log: console.log, warn: console.warn };
  for (const k of Object.keys(original)) console[k] = (...a) => logged.push(a.map(String).join(" "));
  try {
    const key = "nds_secretkeysecretkey01";
    for (const name of ["ping", "get_user"]) {
      await post(serverUrl, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }, key);
    }
    await post(serverUrl, "/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ping", arguments: {} } }, "nds_badkey");
    await fetch(`${serverUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: "{nope" });
    assert.ok(logged.length > 0, "the server should log requests");
    assert.ok(!logged.some((l) => l.includes(key) || l.includes("nds_badkey")), `a log line leaked a key: ${logged.join(" | ")}`);
    assert.ok(mock.state.requests.every((r) => r.urlQuery === ""), "an upstream URL carried a query string");
  } finally {
    Object.assign(console, original);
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