import { test } from "node:test";
import assert from "node:assert/strict";
import { startMockServer, fail } from "./mock-server.mjs";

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
    assert.equal(body.server, "subsonic-mcp");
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
// ---- GET /whoami --------------------------------------------------------------------------------------------------

async function whoami(serverUrl, bearer) {
  const headers = bearer ? { authorization: `Bearer ${bearer}` } : {};
  const res = await fetch(`${serverUrl}/whoami`, { headers });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, wwwAuth: res.headers.get("www-authenticate") };
}

async function withServer(handlers, fn, { mockState } = {}) {
  const mock = await startMockServer(handlers);
  if (mockState) Object.assign(mock.state, mockState);
  const http = await startHttpServer({ baseUrl: mock.baseUrl, port: 0, host: "127.0.0.1" });
  try {
    return await fn(`http://127.0.0.1:${http.address().port}`, mock);
  } finally {
    http.close();
    await mock.close();
  }
}

test("GET /whoami answers the key's username from tokenInfo, over a POST form", async () => {
  await withServer({}, async (url, mock) => {
    const r = await whoami(url, "nds_alice");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { username: "user-of-nds_alice" });
    const call = mock.state.requests.find((q) => q.ep === "tokenInfo");
    assert.equal(call.method, "POST");
    assert.equal(call.urlQuery, "", "the key must not be in the URL");
    assert.equal(call.params.apiKey, "nds_alice");
    assert.equal(call.params.u, undefined);
  });
});

test("GET /whoami is 401 without a key and for an invalid key (error 44) or unknown user (40)", async () => {
  await withServer({}, async (url) => {
    const none = await whoami(url);
    assert.equal(none.status, 401);
    assert.match(none.wwwAuth, /^Bearer/);
    const bad = await whoami(url, "nds_badkey"); // the mock answers error 44
    assert.equal(bad.status, 401);
    assert.match(bad.wwwAuth, /^Bearer/);
  });
  await withServer({ tokenInfo: () => fail("Wrong username or password", 40) }, async (url) => {
    assert.equal((await whoami(url, "nds_x")).status, 401);
  });
});

test("GET /whoami is 502 when the Subsonic server fails or cannot be reached", async () => {
  await withServer({ tokenInfo: () => { throw new Error("boom"); } }, async (url) => {
    const r = await whoami(url, "nds_x");
    assert.equal(r.status, 502);
    assert.equal(r.body.error, "upstream_error");
  });
  await withServer({ tokenInfo: () => fail("Some other failure", 0) }, async (url) => {
    assert.equal((await whoami(url, "nds_x")).status, 502);
  });
  const dead = await startMockServer();
  const baseUrl = dead.baseUrl;
  await dead.close(); // nothing listens there any more
  const http = await startHttpServer({ baseUrl, port: 0, host: "127.0.0.1" });
  try {
    assert.equal((await whoami(`http://127.0.0.1:${http.address().port}`, "nds_x")).status, 502);
  } finally {
    http.close();
  }
});

test("GET /whoami falls back to ping on a server without tokenInfo (no username)", async () => {
  await withServer({}, async (url, mock) => {
    const ok = await whoami(url, "nds_alice");
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, {});
    assert.ok(mock.state.requests.some((q) => q.ep === "ping"));
    assert.equal((await whoami(url, "nds_badkey")).status, 401, "ping's error 44 is still a 401");
  }, { mockState: { noTokenInfo: true } });
});

test("GET /whoami only allows GET and never logs the key", async () => {
  const logged = [];
  const original = { error: console.error, log: console.log, warn: console.warn };
  for (const k of Object.keys(original)) console[k] = (...a) => logged.push(a.map(String).join(" "));
  try {
    await withServer({}, async (url, mock) => {
      const post = await fetch(`${url}/whoami`, { method: "POST", headers: { authorization: "Bearer nds_secretwhoami01" } });
      assert.equal(post.status, 405);
      assert.equal(post.headers.get("allow"), "GET");
      await whoami(url, "nds_secretwhoami01");
      await whoami(url, "nds_badkey");
      assert.ok(mock.state.requests.every((q) => q.urlQuery === ""));
    });
    assert.ok(logged.length > 0);
    assert.ok(!logged.some((l) => l.includes("nds_secretwhoami01") || l.includes("nds_badkey")), `a log line leaked a key: ${logged.join(" | ")}`);
  } finally {
    Object.assign(console, original);
  }
});
