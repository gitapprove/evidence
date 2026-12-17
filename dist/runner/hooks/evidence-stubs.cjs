// The fake-host helper for capture scripts (docs/matryoshka-evidence-plan.md, section 7.8):
//
//   import { fakeHost } from "gitapprove-evidence/stubs";
//   const stripe = fakeHost("api.stripe.com", {
//     "GET /v1/prices/:id": { id: "price_pro", unit_amount: 2900, currency: "usd" },
//     "POST /v1/subscriptions": (req) => ({ id: "sub_1", status: "active", items: req.body }),
//   });
//
// It serves a fake of an outside host on 127.0.0.1, on the port fakeHostPort(host) names
// (lib/evidence/agent-logs.ts; the same function below), and the authoring agent declares the
// matching `hosts` stub for the script (lib/evidence/authoring/stubs.ts, withFakeHostStubs), so the
// run's Node processes, the app server included, reach this fake instead of the host. It listens on
// loopback only and opens no connection itself: it adds no network access.
//
// The runner resolves the module name to this file (node-http.cjs's resolve hook, and a tsconfig
// `paths` entry for Playwright). In a Playwright run the file is also loaded by the runner process
// that collects tests; only a worker (TEST_WORKER_INDEX) serves, so the port is the worker's.
"use strict";
const http = require("node:http");

const LOOPBACK =
  /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?|[a-z0-9.-]+\.localhost|example\.(?:com|org|net)|[a-z0-9.-]+\.(?:test|invalid|example|localhost))$/i;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function fnv(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** The loopback port a host's fake listens on (lib/evidence/agent-logs.ts, fakeHostPort). */
function fakeHostPort(host) {
  return 41000 + (fnv(String(host).trim().toLowerCase()) % 8000);
}

const REPLY = Symbol.for("gitapprove.evidence.reply");
/** An answer with its own status and headers: reply(402, { error: { code: "card_declined" } }). */
function reply(status, body, headers) {
  return { [REPLY]: true, status, body, headers: headers || {} };
}

function compile(key) {
  const m = /^\s*(?:([A-Za-z]+)\s+)?(\S+)\s*$/.exec(String(key));
  if (!m) throw new Error(`fakeHost: a route is "METHOD /path" or "/path": ${key}`);
  const method = m[1] ? m[1].toUpperCase() : null;
  const pattern = m[2];
  if (pattern === "*") return { key, method, match: () => ({}) };
  const names = [];
  const re = new RegExp(
    "^" +
      pattern
        .split("/")
        .map((seg) => {
          if (seg === "*") return "[^/]*";
          if (seg.startsWith(":")) {
            names.push(seg.slice(1));
            return "([^/]+)";
          }
          return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        })
        .join("/") +
      "/?$",
  );
  return {
    key,
    method,
    match: (path) => {
      const r = re.exec(path);
      if (!r) return null;
      const params = {};
      names.forEach((n, i) => (params[n] = decodeURIComponent(r[i + 1])));
      return params;
    },
  };
}

function parseBody(raw, type) {
  if (!raw) return null;
  const t = String(type || "").toLowerCase();
  try {
    if (t.includes("json") || /^\s*[{[]/.test(raw)) return JSON.parse(raw);
  } catch {
    // not JSON after all
  }
  if (t.includes("x-www-form-urlencoded")) {
    const out = {};
    for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
    return out;
  }
  return raw;
}

const active = new Map();

/** Serving in this process: not in the Playwright runner process that only collects tests. */
function shouldServe() {
  if (process.env.EVIDENCE_PW_SCRIPTS !== undefined && process.env.TEST_WORKER_INDEX === undefined)
    return false;
  return true;
}

/**
 * Serve a fake of `host` on 127.0.0.1:fakeHostPort(host). `options.env` ({ NAME: "value" }, string
 * literals) is not read here: GitApprove declares it for the script's run (stubs.ts,
 * withFakeHostStubs), so the app server starts with it. `options.quiet` keeps it off stderr. `routes` maps "METHOD /path/:param" (or
 * "/path" for any method, "*" for anything) to the answer: a value (sent as JSON with 200), a
 * function of the request ({ method, path, params, query, headers, body }) returning one, or
 * reply(status, body, headers). A request no route matches gets 404 and is reported on stderr.
 * Returns { host, port, url, calls, ready, close }.
 */
function fakeHost(host, routes, options) {
  const name = String(host || "")
    .trim()
    .toLowerCase();
  if (!HOSTNAME.test(name) || LOOPBACK.test(name))
    throw new Error(`fakeHost: ${String(host).slice(0, 80)} is not a host name outside loopback`);
  const table = Object.entries(routes || {}).map(([k, v]) => ({ ...compile(k), answer: v }));
  const port = fakeHostPort(name);
  const prev = active.get(name);
  if (prev) {
    prev.table = table;
    return prev.handle;
  }
  const state = { table, server: null };
  const calls = [];
  const log =
    options && options.quiet
      ? () => {}
      : (line) => process.stderr.write(`[fakeHost ${name}] ${line}\n`);
  const handle = {
    host: name,
    port,
    url: `http://127.0.0.1:${port}`,
    calls,
    ready: Promise.resolve(),
    close: () =>
      new Promise((resolve) => {
        active.delete(name);
        if (!state.server) return resolve();
        state.server.close(() => resolve());
        if (typeof state.server.closeAllConnections === "function")
          state.server.closeAllConnections();
      }),
  };
  state.handle = handle;
  active.set(name, state);
  if (!shouldServe()) return handle;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    try {
      for await (const c of req) raw += c;
    } catch {
      // a client that went away
    }
    const url = new URL(req.url || "/", `http://${name}`);
    const query = {};
    for (const [k, v] of url.searchParams) query[k] = v;
    const request = {
      method: String(req.method || "GET").toUpperCase(),
      path: url.pathname,
      params: {},
      query,
      headers: req.headers,
      body: parseBody(raw, req.headers["content-type"]),
    };
    let route = null;
    for (const r of state.table) {
      if (r.method && r.method !== request.method) continue;
      const params = r.match(url.pathname);
      if (params) {
        route = r;
        request.params = params;
        break;
      }
    }
    calls.push({
      method: request.method,
      path: request.path,
      query,
      body: request.body,
      matched: !!route,
    });
    const send = (status, body, headers) => {
      const text =
        typeof body === "string" ? body : JSON.stringify(body === undefined ? null : body);
      res.writeHead(status, {
        "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
        ...(headers || {}),
      });
      res.end(text);
    };
    if (!route) {
      log(
        `no route for ${request.method} ${request.path}: add "${request.method} ${request.path}" to its routes (answered 404)`,
      );
      return send(404, {
        error: { message: `fakeHost ${name}: no route for ${request.method} ${request.path}` },
      });
    }
    try {
      let out = typeof route.answer === "function" ? await route.answer(request) : route.answer;
      if (out && out[REPLY]) return send(out.status, out.body, out.headers);
      return send(200, out);
    } catch (e) {
      log(`the answer for ${route.key} threw: ${String((e && e.message) || e)}`);
      return send(500, { error: { message: `fakeHost ${name}: the answer threw` } });
    }
  });
  state.server = server;
  server.unref();
  handle.ready = new Promise((resolve) => {
    server.once("listening", () => resolve());
    server.once("error", (e) => {
      log(`cannot listen on 127.0.0.1:${port}: ${String((e && e.code) || e)}`);
      resolve();
    });
  });
  server.listen(port, "127.0.0.1");
  return handle;
}

module.exports = { fakeHost, fakeHostPort, reply };
