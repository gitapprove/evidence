// Records outgoing HTTP calls to loopback services made by Node tests
// (http, https and fetch), for backend evidence (plan section 8). Loaded with
// NODE_OPTIONS=--require. It never throws into the test: any failure in the hook
// is written to failures.ndjson and the call proceeds unchanged. Credentials are
// never recorded: only whether an Authorization or Cookie header was present.
//
// Performance evidence (docs/evidence-performance-plan.md, sections 4 and 5):
//  - Client timing: every recorded call carries durationMs and wall-clock
//    start/end (epoch ms). In a timing-only repetition (EVIDENCE_PERF_RUN set)
//    the call is written to perf-http-<run>-<pid>.ndjson with a body hash and
//    the status instead of the exchange, and nothing else is kept. In a
//    repetition the response headers X-Evidence-Query-Count and
//    X-Evidence-Query-Time-Ms, when a server in any language sets them, are read
//    (strictly: a plain non-negative integer; the time may have up to three
//    decimals) and stored as appQueryCount / appQueryTimeMs; phase 1 never reads
//    them (docs/evidence-performance-plan.md section 4).
//  - Declared host stubs (lib/evidence/authoring/stubs.ts): EVIDENCE_STUB_HOSTS maps outbound
//    hosts to loopback ports. A call this process makes to one of those hosts (http, https or
//    fetch; the app server a Playwright webServer starts inherits the hook) goes to plain HTTP on
//    127.0.0.1 at that port instead, where the capture script serves a fake (http and https keep
//    the original Host header; fetch cannot). Nothing else is redirected, and the target is always loopback, so a stub never
//    widens the sandbox. Each redirected call is written to stubs-<pid>.ndjson in phase 1.
//  - Blocked outbound connections (lib/evidence/agent-logs.ts): a call to a host outside loopback
//    that is not redirected and fails (no network, a name that does not resolve, the sandbox
//    gateway's refusal: 403 with x-egress: denied) is written to egress-<pid>.ndjson in phase 1
//    with the host, port, method, path (no query), the error and which process made it, so the
//    authoring agent is told what its run could not reach. The call itself is left unchanged: the
//    hook observes its events without adding a listener.
//  - The fake-host helper (runner/hooks/evidence-stubs.cjs) and the state-setup helper
//    (runner/hooks/evidence-setup.cjs): the module names "gitapprove-evidence/stubs" and
//    "gitapprove-evidence/setup" resolve to them in any process the hook is loaded in.
//  - Server side, timing-only repetitions ONLY (phase 1 is left untouched):
//    when this process serves HTTP (it may be a server child that only
//    inherited NODE_OPTIONS), each incoming request runs inside an
//    AsyncLocalStorage context and calls on database drivers that are already
//    loaded (pg, mysql2, better-sqlite3, node:sqlite, sqlite3, postgres, tedious
//    and so mssql, mongodb) are counted and timed. Servers: http, https and the
//    http2 compatibility API (the 'request' event). Query text is never read or
//    recorded; only the count and the total time. In a repetition the hook's own
//    notes go to perf-failures-<run>.ndjson, not failures.ndjson.
"use strict";
const fs = require("node:fs");
const { AsyncLocalStorage } = require("node:async_hooks");
const { performance } = require("node:perf_hooks");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");

const DIR = process.env.EVIDENCE_ARTIFACT_DIR;
const TEST_FILE = process.env.EVIDENCE_TEST_FILE || "unknown";
// Playwright: one worker runs several files, so the test file is the one the shim's fixture sets
// for the test running now (runner/hooks/playwright-shim.ts); nothing is recorded outside a test
// (the webServer, which inherits the same environment, never sets it).
const FROM_GLOBAL = process.env.EVIDENCE_HTTP_TEST_GLOBAL === "1";
const testFileNow = () => (FROM_GLOBAL ? globalThis.__EVIDENCE_TEST_FILE : TEST_FILE);
const LIMIT = 64 * 1024;
if (!DIR) return;
const RAW = path.join(DIR, "raw");
const PERF_RUN = process.env.EVIDENCE_PERF_RUN || "";
const ORIGIN = performance.timeOrigin;
let seq = 0;

const round3 = (n) => Math.round(n * 1000) / 1000;
// FNV-1a over the UTF-16 code units; the collector computes the same hash from
// the phase-1 request body to build its match key.
function fnv(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// An error's message can carry the whole URL it failed on (userinfo, query, fragment:
// a token in any of them). Records keep the stable class/code and a sanitized message:
// URLs lose userinfo, query and fragment, a bare query/fragment and a credential
// assignment are dropped/redacted. Applied centrally where records are written
// (blocked, note), so no caller can leak one.
function sanitizeErrorText(text) {
  let s = String(text ?? "");
  s = s.replace(/\b([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>()[\]{}]+/gi, (m, scheme) => {
    const trail = (m.match(/[.,;:]+$/) || [""])[0];
    const core = trail ? m.slice(0, -trail.length) : m;
    const rest = core.slice((scheme || "").length + 2);
    const slash = rest.indexOf("/");
    const authority = slash >= 0 ? rest.slice(0, slash) : rest;
    const host = authority.slice(authority.lastIndexOf("@") + 1).split(/[?#]/)[0];
    const pathPart = slash >= 0 ? rest.slice(slash).split(/[?#]/)[0] : "";
    return `${scheme || ""}//${host}${pathPart}${trail}`;
  });
  s = s.replace(/[^\s/@:"']+:[^\s/@:"']+@/g, "");
  s = s.replace(/\?[^\s"'<>()[\]{}]+/g, "");
  s = s.replace(/#[^\s"'<>()[\]{}]*=[^\s"'<>()[\]{}]*/g, "");
  s = s.replace(/\b(bearer|basic)\s+[^\s,;]+/gi, "$1 <redacted>");
  s = s.replace(
    /\b(access[_-]?token|api[_-]?key|auth|authorization|cookie|credential|password|passwd|private[_-]?key|secret|session|token)(\s*[:=]\s*)[^\s,;&]+/gi,
    "$1$2<redacted>",
  );
  return s;
}
const FAILURES = PERF_RUN ? `perf-failures-${PERF_RUN}.ndjson` : "failures.ndjson";
function note(where, err) {
  try {
    fs.mkdirSync(RAW, { recursive: true });
    fs.appendFileSync(
      path.join(RAW, FAILURES),
      JSON.stringify({
        where,
        reason: sanitizeErrorText((err && err.message) || err).slice(0, 400),
      }) + "\n",
    );
  } catch {}
}

function isLoopback(host) {
  const h = String(host || "")
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h.endsWith(".localhost")
  );
}

// ---- declared host stubs (see the header)
const STUB_HOSTS = new Map();
let STUB_FILES = [];
try {
  const v = JSON.parse(process.env.EVIDENCE_STUB_HOSTS || "{}");
  for (const [h, p] of Object.entries(v || {}))
    if (
      typeof h === "string" &&
      /^[a-z0-9.-]{1,253}$/i.test(h) &&
      !isLoopback(h) &&
      Number.isInteger(p) &&
      p >= 1024 &&
      p <= 65535
    )
      STUB_HOSTS.set(h.toLowerCase(), p);
  const f = JSON.parse(process.env.EVIDENCE_STUB_FILES || "[]");
  if (Array.isArray(f)) STUB_FILES = f.filter((x) => typeof x === "string").slice(0, 20);
} catch (e) {
  note("stub-hosts", e);
}
let stubRecords = 0;
function stubHit(host, method, target) {
  if (PERF_RUN || stubRecords >= 1000) return;
  stubRecords++;
  try {
    fs.mkdirSync(RAW, { recursive: true });
    fs.appendFileSync(
      path.join(RAW, `stubs-${process.pid}.ndjson`),
      JSON.stringify({
        kind: "host",
        files: STUB_FILES,
        pattern: host,
        hits: 1,
        urls: [
          `${method} https://${host}${String(target || "/")
            .split("?")[0]
            .slice(0, 250)}`,
        ],
      }) + "\n",
    );
  } catch (e) {
    note("stub-hosts", e);
  }
}
const plainRequest = http.request;

// ---- blocked outbound connections (see the header)
// Which process this is, for the agent: the capture script (a Playwright worker, or the process a
// per-file runner started for the script), Playwright's runner, or the app server the run started.
function processLabel() {
  try {
    if (process.env.TEST_WORKER_INDEX !== undefined) return "capture script (Playwright worker)";
    const argv = process.argv.slice(1).map(String);
    const first = argv[0] || "";
    if (/playwright/.test(first) && argv.includes("test")) return "Playwright runner";
    const file = process.env.EVIDENCE_TEST_FILE || "";
    if (file && (argv.some((a) => a.endsWith(file)) || /jest|vitest/.test(first)))
      return "capture script";
    const rel = first ? path.relative(process.cwd(), first) || first : "";
    const shown = rel && !rel.startsWith("..") ? rel : path.basename(first);
    return `app server (node ${shown || "?"})`.slice(0, 120);
  } catch {
    return "a Node process";
  }
}
let blockedRecords = 0;
function blocked(protocol, host, port, method, target, error) {
  if (PERF_RUN || blockedRecords >= 500) return;
  blockedRecords++;
  try {
    fs.mkdirSync(RAW, { recursive: true });
    const p = String(target || "/")
      .split("?")[0]
      .slice(0, 300);
    fs.appendFileSync(
      path.join(RAW, `egress-${process.pid}.ndjson`),
      JSON.stringify({
        source: "node",
        process: processLabel(),
        host: String(host || "")
          .toLowerCase()
          .slice(0, 253),
        port: Number(port) || (protocol === "https" ? 443 : 80),
        protocol,
        method: String(method || "GET")
          .toUpperCase()
          .slice(0, 16),
        path: p,
        error: sanitizeErrorText(error || "failed").slice(0, 200),
        testFile: testFileNow() || undefined,
      }) + "\n",
    );
  } catch (e) {
    note("egress", e);
  }
}
const errorText = (e) => {
  try {
    const c = (e && (e.code || (e.cause && e.cause.code))) || "";
    const cls = (e && e.cause && e.cause.name) || (e && e.name) || "";
    const m = sanitizeErrorText((e && e.cause && e.cause.message) || (e && e.message) || String(e));
    const head = c || (cls && cls !== "Error" ? cls : "");
    return head ? `${head}${m && !m.includes(head) ? `: ${m}` : ""}` : m;
  } catch {
    return "failed";
  }
};
const deniedText = (status, get) => {
  try {
    if (status === 403 && String(get("x-egress") || "").toLowerCase() === "denied")
      return `refused by the sandbox (${String(get("x-egress-reason") || "no network").slice(0, 80)})`;
  } catch {}
  return null;
};
// Observe a client request's error and response without adding listeners (a listener would change
// what an unhandled error does in the app).
function watchOutbound(req, protocol, host, port, method, target, refusedOnly) {
  try {
    const emit = req.emit;
    req.emit = function (ev, a) {
      try {
        if (ev === "error") {
          if (!refusedOnly || (a && a.code === "ECONNREFUSED"))
            blocked(protocol, host, port, method, target, errorText(a));
        } else if (ev === "response" && a && !refusedOnly) {
          const d = deniedText(a.statusCode, (n) => a.headers && a.headers[n]);
          if (d) blocked(protocol, host, port, method, target, d);
        }
      } catch {}
      return emit.apply(this, arguments);
    };
  } catch (e) {
    note("egress", e);
  }
}

const KEEP = new Set(["content-type", "cache-control", "etag", "vary", "content-length"]);
function keepHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    const lower = k.toLowerCase();
    if (KEEP.has(lower)) out[lower] = String(Array.isArray(v) ? v[0] : v).slice(0, 200);
  }
  return out;
}
function hasAuth(h) {
  for (const k of Object.keys(h || {})) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "cookie") return true;
  }
  return false;
}
function asText(buf, total) {
  const truncated = total > LIMIT;
  return { text: buf.subarray(0, LIMIT).toString("utf8"), truncated };
}

// A response body as the client reads it: Playwright's request fixture (and any client that asks
// for it) gets gzip, deflate or brotli, and the stream the hook sees is the compressed bytes. A body
// cut at LIMIT is decoded as far as it goes and stays marked truncated.
function decodedText(buf, total, encoding) {
  const enc = String(encoding || "")
    .trim()
    .toLowerCase();
  if (!buf.length || !["gzip", "x-gzip", "deflate", "br"].includes(enc)) return asText(buf, total);
  try {
    const zlib = require("node:zlib");
    const partial = total > buf.length;
    const out =
      enc === "br"
        ? zlib.brotliDecompressSync(buf, {
            finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
          })
        : enc === "deflate"
          ? zlib.inflateSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
          : zlib.gunzipSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    const r = asText(out, out.length);
    return { text: r.text, truncated: r.truncated || partial };
  } catch {
    return asText(buf, total);
  }
}

function append(name, rec) {
  try {
    fs.mkdirSync(RAW, { recursive: true });
    fs.appendFileSync(path.join(RAW, name), JSON.stringify(rec) + "\n");
  } catch (e) {
    note("write", e);
  }
}

// App-reported query numbers (repetitions only). `get` returns a header's value or
// undefined. Anything that is not a plain non-negative integer (a list because the
// header was sent twice, a sign, an exponent, a huge number) is ignored: the count
// then reads as not reported. The time is optional and only kept with a valid count.
function appQueryOf(get) {
  if (!PERF_RUN) return null;
  try {
    const c = get("x-evidence-query-count");
    if (typeof c !== "string" || !/^\d{1,9}$/.test(c)) return null;
    const t = get("x-evidence-query-time-ms");
    const ok = typeof t === "string" && /^\d{1,9}(\.\d{1,3})?$/.test(t);
    return { count: Number(c), timeMs: ok ? Math.round(Number(t)) : null };
  } catch {
    return null;
  }
}

// `t0` and `t1` are performance.now() readings (monotonic) taken when the
// request was created and when the response body ended.
function write(rec, t0, t1) {
  try {
    const testFile = testFileNow();
    if (!testFile) return;
    const timing = {
      durationMs: round3(t1 - t0),
      start: round3(ORIGIN + t0),
      end: round3(ORIGIN + t1),
    };
    const n = seq++;
    const { appQuery: _appQuery, ...plain } = rec;
    void _appQuery;
    if (PERF_RUN) {
      append(`perf-http-${PERF_RUN}-${process.pid}.ndjson`, {
        testFile,
        seq: n,
        method: rec.method,
        target: rec.target,
        bodyHash: typeof rec.requestBody === "string" ? fnv(rec.requestBody) : null,
        status: rec.status,
        ...(rec.appQuery
          ? { appQueryCount: rec.appQuery.count, appQueryTimeMs: rec.appQuery.timeMs }
          : {}),
        ...timing,
      });
    } else {
      append(`http-${process.pid}.ndjson`, {
        kind: "request-response",
        testFile,
        seq: n,
        ...plain,
        ...timing,
      });
    }
  } catch (e) {
    note("write", e);
  }
}

// A call to a declared host, sent to the script's fake on loopback instead; null for any other call.
function redirectRequest(args, protocol) {
  try {
    let opts;
    let cb;
    if (typeof args[0] === "string" || args[0] instanceof URL) {
      const u = new URL(String(args[0]));
      opts = { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: "GET" };
      if (args[1] && typeof args[1] === "object") opts = { ...opts, ...args[1] };
      cb = typeof args[1] === "function" ? args[1] : args[2];
    } else if (args[0] && typeof args[0] === "object") {
      opts = args[0];
      cb = args[1];
    } else return null;
    const host = String(opts.hostname || (opts.host ? String(opts.host).split(":")[0] : ""))
      .toLowerCase()
      .replace(/\.$/, "");
    const port = STUB_HOSTS.get(host);
    if (!port) return null;
    const headers = { ...(opts.headers || {}) };
    for (const k of Object.keys(headers)) if (k.toLowerCase() === "host") delete headers[k];
    headers.host = host;
    const method = String(opts.method || "GET").toUpperCase();
    stubHit(host, method, opts.path);
    const next = {
      method,
      path: opts.path || "/",
      headers,
      hostname: "127.0.0.1",
      port,
      protocol: "http:",
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    };
    const req = typeof cb === "function" ? plainRequest(next, cb) : plainRequest(next);
    // A redirected call that fails (nothing listening on the fake's port) is a blocked
    // connection against the original host, so the agent is told the fake did not answer
    // instead of seeing only the app's error.
    watchOutbound(
      req,
      String(protocol || "https:").replace(":", ""),
      host,
      opts.port || (protocol === "https:" ? 443 : 80),
      method,
      opts.path || "/",
    );
    return req;
  } catch (e) {
    note("stub-hosts", e);
    return null;
  }
}

// ---- http / https
function wrapRequest(mod, protocol) {
  const orig = mod.request;
  mod.request = function patched(...args) {
    if (STUB_HOSTS.size > 0) {
      const redirected = redirectRequest(args, protocol);
      if (redirected) return redirected;
    }
    let t0 = 0;
    try {
      t0 = performance.now();
    } catch {}
    const req = orig.apply(this, args);
    try {
      let opts = {};
      if (typeof args[0] === "string" || args[0] instanceof URL) {
        const u = new URL(String(args[0]));
        opts = { hostname: u.hostname, path: u.pathname + u.search, method: "GET" };
        if (args[1] && typeof args[1] === "object" && typeof args[1] !== "function")
          opts = { ...opts, ...args[1] };
      } else if (args[0] && typeof args[0] === "object") opts = args[0];
      const host = opts.hostname || (opts.host ? String(opts.host).split(":")[0] : "localhost");
      // A loopback call that cannot connect (nothing listens on that port: a fake not started, a
      // setting pointed at the wrong port) is reported too, except Playwright's own wait for its
      // webServer, which retries until the server is up.
      if (isLoopback(host) && processLabel() !== "Playwright runner")
        watchOutbound(
          req,
          protocol.replace(":", ""),
          host,
          opts.port ||
            (opts.host && String(opts.host).split(":")[1]) ||
            (protocol === "https:" ? 443 : 80),
          opts.method || "GET",
          opts.path || "/",
          true,
        );
      if (!isLoopback(host)) {
        watchOutbound(
          req,
          protocol.replace(":", ""),
          host,
          opts.port ||
            (opts.host && String(opts.host).split(":")[1]) ||
            (protocol === "https:" ? 443 : 80),
          opts.method || "GET",
          opts.path || "/",
        );
        return req;
      }
      const method = String(opts.method || "GET").toUpperCase();
      const target = String(opts.path || "/").slice(0, 2000);
      const reqHeaders = req.getHeaders ? req.getHeaders() : opts.headers || {};
      const chunks = [];
      let reqLen = 0;
      const ow = req.write,
        oe = req.end;
      const keep = (c, enc) => {
        try {
          const b = Buffer.isBuffer(c) ? c : Buffer.from(c, typeof enc === "string" ? enc : "utf8");
          if (reqLen < LIMIT) chunks.push(b);
          reqLen += b.length;
        } catch {}
      };
      req.write = function (c, enc, cb) {
        if (c != null) keep(c, enc);
        return ow.call(this, c, enc, cb);
      };
      req.end = function (c, enc, cb) {
        if (c != null && typeof c !== "function") keep(c, enc);
        return oe.call(this, c, enc, cb);
      };
      req.on("response", (res) => {
        const rc = [];
        let rl = 0;
        res.on("data", (d) => {
          if (rl < LIMIT) rc.push(d);
          rl += d.length;
        });
        res.on("end", () => {
          try {
            const t1 = performance.now();
            const rb = decodedText(Buffer.concat(rc), rl, res.headers["content-encoding"]);
            const qb = asText(Buffer.concat(chunks), reqLen);
            const ct = reqHeaders["content-type"];
            write(
              {
                method,
                target,
                hadAuth: hasAuth(reqHeaders),
                requestContentType: ct ? String(ct).slice(0, 200) : null,
                requestBody: reqLen ? qb.text : null,
                status: res.statusCode || 0,
                appQuery: appQueryOf((n) => res.headers[n]),
                responseHeaders: keepHeaders(res.headers),
                responseBody: rl ? rb.text : null,
                responseBytes: rl,
                truncated: rb.truncated || qb.truncated,
              },
              t0,
              t1,
            );
          } catch (e) {
            note("response", e);
          }
        });
      });
    } catch (e) {
      note("request", e);
    }
    return req;
  };
  const origGet = mod.get;
  mod.get = function patchedGet(...args) {
    const r = mod.request(...args);
    r.end();
    return r;
  };
  void origGet;
  void protocol;
}
wrapRequest(http, "http:");
wrapRequest(https, "https:");

// ---- fetch (undici)
if (typeof globalThis.fetch === "function") {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async function patchedFetch(input, init) {
    let url;
    try {
      url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
    } catch {
      return origFetch(input, init);
    }
    const stubPort = STUB_HOSTS.get(url.hostname.toLowerCase());
    if (stubPort) {
      const method = String(
        (init && init.method) || (typeof input === "object" && input.method) || "GET",
      ).toUpperCase();
      stubHit(url.hostname.toLowerCase(), method, url.pathname + url.search);
      const next = `http://127.0.0.1:${stubPort}${url.pathname}${url.search}`;
      // fetch cannot carry the original Host header (it is the one header it always sets itself).
      const sent =
        typeof input === "string" || input instanceof URL
          ? origFetch(next, init)
          : origFetch(new Request(next, input), init);
      return sent.catch((e) => {
        blocked(
          url.protocol.replace(":", ""),
          url.hostname,
          url.port || (url.protocol === "https:" ? 443 : 80),
          method,
          url.pathname,
          errorText(e),
        );
        throw e;
      });
    }
    if (!isLoopback(url.hostname)) {
      const m = String(
        (init && init.method) || (typeof input === "object" && input.method) || "GET",
      );
      const proto = url.protocol.replace(":", "");
      const port = url.port || (proto === "https" ? 443 : 80);
      return origFetch(input, init).then(
        (res) => {
          const d = deniedText(res.status, (n) => res.headers.get(n));
          if (d) blocked(proto, url.hostname, port, m, url.pathname, d);
          return res;
        },
        (e) => {
          blocked(proto, url.hostname, port, m, url.pathname, errorText(e));
          throw e;
        },
      );
    }
    const method = String(
      (init && init.method) || (typeof input === "object" && input.method) || "GET",
    ).toUpperCase();
    const headers = new Headers(
      (init && init.headers) || (typeof input === "object" && input.headers) || {},
    );
    let body = null;
    try {
      if (init && typeof init.body === "string") body = init.body.slice(0, LIMIT);
    } catch {}
    const t0 = performance.now();
    let res;
    try {
      res = await origFetch(input, init);
    } catch (e) {
      // Nothing listening on that loopback port (see the http hook above).
      const code = e && e.cause && e.cause.code;
      if (code === "ECONNREFUSED" && processLabel() !== "Playwright runner")
        blocked(
          url.protocol.replace(":", ""),
          url.hostname,
          url.port || (url.protocol === "https:" ? 443 : 80),
          method,
          url.pathname,
          errorText(e),
        );
      throw e;
    }
    try {
      const clone = res.clone();
      const buf = Buffer.from(await clone.arrayBuffer());
      const t1 = performance.now();
      const rb = asText(buf, buf.length);
      const hdr = {};
      res.headers.forEach((v, k) => {
        hdr[k] = v;
      });
      write(
        {
          method,
          target: (url.pathname + url.search).slice(0, 2000),
          hadAuth: headers.has("authorization") || headers.has("cookie"),
          requestContentType: headers.get("content-type"),
          requestBody: body,
          status: res.status,
          appQuery: appQueryOf((n) => res.headers.get(n) ?? undefined),
          responseHeaders: keepHeaders(hdr),
          responseBody: buf.length ? rb.text : null,
          responseBytes: buf.length,
          truncated: rb.truncated || (typeof init?.body === "string" && init.body.length > LIMIT),
        },
        t0,
        t1,
      );
    } catch (e) {
      note("fetch", e);
    }
    return res;
  };
}

// ---- server side: per-request query counting (plan section 4)
//
// Every incoming request runs inside an AsyncLocalStorage context. Calls on the
// database drivers that are already in the module cache are counted while a
// request context is active. A driver is never loaded from here: it is found
// in require.cache and patched in place, idempotently. A record is written when
// the response finishes. Nothing here may break the server it observes.
const als = new AsyncLocalStorage();
const PATCHED = Symbol.for("gitapprove.evidence.query-hook");
let hookedAny = false;
// Counts every method wrapped for the first time: a request during which it
// moves saw a driver become hooked part way, so its count is incomplete.
let patchGen = 0;
let cacheSize = -1;
let serverRecords = 0;
const MAX_SERVER_RECORDS = 50000;

function ownerOf(proto, name) {
  for (let p = proto; p; p = Object.getPrototypeOf(p))
    if (Object.prototype.hasOwnProperty.call(p, name)) return p;
  return null;
}

// A driver's native code calls back from outside the AsyncLocalStorage context of
// the request that issued the call (a socket or thread-pool completion), so a
// query issued from inside a callback would not be counted. Every callback handed
// to a driver is therefore wrapped to run in the context captured at call time.
// `this`, the arguments, the return value and a thrown exception pass through.
const CTX = Symbol("gitapprove.evidence.ctx");
const ORIG = Symbol("gitapprove.evidence.orig");
function inCtx(ctx, fn) {
  if (typeof fn !== "function") return fn;
  const base = fn[ORIG] || fn;
  const bound = function (...a) {
    return als.run(ctx, () => base.apply(this, a));
  };
  bound[ORIG] = base;
  return bound;
}
// An emitter a driver hands back (mysql2 Query, pg Query) or is given (tedious
// Request) emits its events from the driver's own context: its emit() is made to
// enter ctx. A reused object is re-pointed to the context of its latest call.
function emitInCtx(ctx, obj) {
  try {
    if (!obj || typeof obj.emit !== "function") return;
    if (obj.emit[CTX]) {
      obj.emit[CTX] = ctx;
      return;
    }
    const own = Object.getOwnPropertyDescriptor(obj, "emit");
    if (own && (own.get || own.set || !own.writable)) return;
    const emit = obj.emit;
    const bound = function (...a) {
      return als.run(bound[CTX], () => emit.apply(this, a));
    };
    bound[CTX] = ctx;
    obj.emit = bound;
  } catch {}
}

// postgres.js 3 runs one query of its own on a connection's first use (the array
// type catalog, unless fetch_types is false): not the application's. Recognised
// by comparing the text with the library's fixed statement; the text is never
// kept or recorded.
function isPgTypesFetch(q) {
  const t = q && q.strings;
  return (
    Array.isArray(t) &&
    t.length === 1 &&
    typeof t[0] === "string" &&
    t[0].length < 400 &&
    t[0].includes("from pg_catalog.pg_type a") &&
    t[0].includes("a.typcategory = 'A'")
  );
}

// kind: "exit" (no counting: the call and what it starts are outside any request),
// "bind" (no counting: only callbacks run in the request context; pool
// checkouts, whose callback may run for another request that released a client),
// "sync" (better-sqlite3, node:sqlite), "async" (pg, mongodb: callback or
// promise), "cb" (mysql2, sqlite3: callback), "emitter" (tedious: the first
// argument is a Request that emits "requestCompleted"), "pgjs" (postgres.js 3:
// handle() runs a lazy Query once; counted on its first run only).
function wrapQueryMethod(proto, name, kind) {
  const owner = proto && ownerOf(proto, name);
  if (!owner) return false;
  const desc = Object.getOwnPropertyDescriptor(owner, name);
  const orig = desc && desc.value;
  if (typeof orig !== "function") return false;
  if (orig[PATCHED]) return true;
  const wrapped = function (...args) {
    let ctx;
    try {
      ctx = als.getStore();
    } catch {}
    if (!ctx) return orig.apply(this, args);
    if (kind === "exit") return als.exit(() => orig.apply(this, args));
    if (kind === "bind") {
      const i = args.length - 1;
      if (i >= 0 && typeof args[i] === "function") args[i] = inCtx(ctx, args[i]);
      return orig.apply(this, args);
    }
    if (kind === "pgjs" && this && (this.executed || isPgTypesFetch(this)))
      return orig.apply(this, args);
    ctx.count++;
    const t0 = performance.now();
    let timed = false;
    const done = () => {
      if (timed) return;
      timed = true;
      ctx.timeMs += performance.now() - t0;
    };
    if (kind === "sync") {
      try {
        return orig.apply(this, args);
      } finally {
        done();
      }
    }
    if (kind === "pgjs") {
      // The query's own settle functions are wrapped (the promise itself is not
      // touched, so a rejection nobody handles is still unhandled).
      try {
        for (const k of ["resolve", "reject"]) {
          const f = this[k];
          if (typeof f === "function")
            this[k] = function (...a) {
              done();
              return f.apply(this, a);
            };
        }
      } catch {}
      return orig.apply(this, args);
    }
    if (kind === "emitter") {
      try {
        const r = args[0];
        if (r && typeof r.once === "function") r.once("requestCompleted", done);
        if (r && typeof r.userCallback === "function") r.userCallback = inCtx(ctx, r.userCallback);
        emitInCtx(ctx, r);
      } catch {}
      return orig.apply(this, args);
    }
    const last = args.length - 1;
    if (last >= 0 && typeof args[last] === "function") {
      // sqlite3's each() takes a row callback and a completion callback: every
      // function argument of a "cb" driver is a callback; timing ends at the last.
      const first = kind === "cb" ? 0 : last;
      for (let i = first; i <= last; i++) {
        const cb = args[i];
        if (typeof cb !== "function") continue;
        const bound = inCtx(ctx, cb);
        args[i] =
          i === last
            ? function (...a) {
                done();
                return bound.apply(this, a);
              }
            : bound;
      }
      return orig.apply(this, args);
    }
    const result = orig.apply(this, args);
    try {
      // A fresh Query object (not the statement or connection itself, which sqlite3
      // returns for chaining and which outlives the request).
      if (result !== this && kind !== "sync") emitInCtx(ctx, result);
      if (
        kind === "async" &&
        result &&
        typeof result.then === "function" &&
        Object.getPrototypeOf(result) === Promise.prototype
      ) {
        // A plain promise: return a derived one that passes the outcome through,
        // so the driver's own promise is not marked handled here (a rejection
        // nobody handles still reaches unhandledRejection, on the promise the
        // caller holds).
        return result.then(
          (v) => {
            done();
            return v;
          },
          (e) => {
            done();
            throw e;
          },
        );
      }
      // Anything else (a pg Query, a mysql2 Query: objects with their own API) is
      // returned as it is and only observed through its "end" event. No "error"
      // listener is added: that would swallow an unhandled error event.
      if (result && typeof result === "object" && typeof result.once === "function")
        result.once("end", done);
    } catch {}
    return result;
  };
  try {
    Object.defineProperty(wrapped, "name", { value: orig.name, configurable: true });
  } catch {}
  wrapped[PATCHED] = true;
  Object.defineProperty(owner, name, { ...desc, value: wrapped });
  patchGen++;
  return true;
}

const ROOT =
  /^(.*[\\/]node_modules[\\/](pg|pg-pool|mysql2|better-sqlite3|sqlite3|postgres|tedious|mssql|mongodb))[\\/]/;

function cachedExports(file) {
  try {
    const m = require.cache[file];
    return m ? m.exports : null;
  } catch {
    return null;
  }
}

// The loaded native addons (.node files) of a package, plus its entry exports
// when those are the addon itself (sqlite3).
function nativeAddons(root, keys, entry) {
  const out = entry && entry.Statement ? [entry] : [];
  for (const k of keys) {
    if (!k.startsWith(root) || !k.endsWith(".node")) continue;
    const addon = cachedExports(k);
    if (addon && addon !== entry && addon.Statement) out.push(addon);
  }
  return out;
}

let loadListSize = -1;
let nodeSqliteDone = false;

// node:sqlite is a built-in: it is patched only once the application has loaded
// it (the process' module list says so), never loaded from here, so an app that
// does not use it sees no module load and no experimental warning.
function patchNodeSqlite() {
  const list = process.moduleLoadList;
  if (!Array.isArray(list) || list.length === loadListSize) return;
  loadListSize = list.length;
  if (nodeSqliteDone) return;
  if (!list.some((x) => x === "NativeModule sqlite" || x === "NativeModule node:sqlite")) return;
  nodeSqliteDone = true;
  const mod =
    typeof process.getBuiltinModule === "function"
      ? process.getBuiltinModule("node:sqlite")
      : require("node:sqlite");
  if (!mod) return;
  let ok = wrapQueryMethod(mod.DatabaseSync && mod.DatabaseSync.prototype, "exec", "sync");
  const st = mod.StatementSync && mod.StatementSync.prototype;
  for (const method of ["run", "get", "all", "iterate"])
    ok = wrapQueryMethod(st, method, "sync") || ok;
  if (ok) hookedAny = true;
}

// postgres.js 3 (a CommonJS build or, through the ESM load hook below, its ESM
// build): a Query runs once through handle().
function patchPostgresQuery(Query) {
  const ok = !!Query && wrapQueryMethod(Query.prototype, "handle", "pgjs");
  if (ok) hookedAny = true;
  return ok;
}

function patchDrivers() {
  try {
    patchNodeSqlite();
  } catch (e) {
    note("query-hook", e);
  }
  const keys = Object.keys(require.cache);
  if (keys.length === cacheSize) return;
  cacheSize = keys.length;
  const roots = new Map();
  for (const k of keys) {
    const m = ROOT.exec(k);
    if (m && !roots.has(m[1])) roots.set(m[1], m[2]);
  }
  for (const [root, name] of roots) {
    try {
      const entryExports = () => {
        try {
          return cachedExports(require.resolve(root));
        } catch {
          return null;
        }
      };
      let ok = false;
      if (name === "pg") {
        const mod = entryExports();
        ok = !!mod && !!mod.Client && wrapQueryMethod(mod.Client.prototype, "query", "async");
      } else if (name === "pg-pool") {
        // Pool.query checks a client out with connect(cb); when the pool is busy that
        // callback runs for whichever request released a client, so it is made to run
        // in the context of the request that asked. Not a driver: counts nothing.
        const mod = entryExports();
        wrapQueryMethod(mod && mod.prototype, "connect", "bind");
        continue;
      } else if (name === "mssql") {
        // mssql validates every connection it hands out with `SELECT 1` (its default
        // validateConnection): that is the pool's, not the application's, and is
        // run outside the request context. Nothing is compared or recorded.
        const pool = cachedExports(path.join(root, "lib", "tedious", "connection-pool.js"));
        wrapQueryMethod(
          typeof pool === "function" ? pool.prototype : null,
          "_poolValidate",
          "exit",
        );
        continue;
      } else if (name === "mysql2") {
        const mod = entryExports();
        const conn = mod && mod.Connection && mod.Connection.prototype;
        const q = wrapQueryMethod(conn, "query", "cb");
        const e = wrapQueryMethod(conn, "execute", "cb");
        ok = q || e;
        // Pool.query/execute check a connection out with getConnection(cb), which
        // may be called back for another request (see pg-pool above).
        const pool = cachedExports(path.join(root, "lib", "base", "pool.js"));
        wrapQueryMethod(
          typeof pool === "function" ? pool.prototype : null,
          "getConnection",
          "bind",
        );
      } else if (name === "sqlite3") {
        // Database.run/get/all/each build a Statement and call its method, so only
        // the Statement methods are counted (once each); exec has no Statement.
        // The native addon's classes are the ones patched (they are the same
        // objects as the package exports), so this also finds a sqlite3 that a
        // module registry such as Jest's loaded: the addon itself is always
        // loaded through the real require.
        for (const addon of nativeAddons(root, keys, entryExports())) {
          ok = wrapQueryMethod(addon.Database && addon.Database.prototype, "exec", "cb") || ok;
          const st = addon.Statement && addon.Statement.prototype;
          for (const method of ["run", "get", "all", "each"])
            ok = wrapQueryMethod(st, method, "cb") || ok;
        }
      } else if (name === "tedious") {
        // mssql runs on tedious. Each Request sent is one query; bulk loads and
        // transaction commands are not counted.
        const mod = entryExports();
        const conn = mod && mod.Connection && mod.Connection.prototype;
        for (const method of ["execSql", "execSqlBatch", "execute", "callProcedure"])
          ok = wrapQueryMethod(conn, method, "emitter") || ok;
      } else if (name === "mongodb") {
        // Server.command is the one place every operation's command passes
        // through (find, insert, aggregate, getMore, ...), after server selection
        // and before the connection; handshake, auth and monitoring heartbeats use
        // the connection directly and are not counted. A retry counts again.
        const srv = cachedExports(path.join(root, "lib", "sdam", "server.js"));
        ok = !!srv && !!srv.Server && wrapQueryMethod(srv.Server.prototype, "command", "async");
      } else if (name === "postgres") {
        // postgres.js 4 is ESM only and reports queries on a diagnostics channel
        // (subscribed at startup, below); this is the 3.x CommonJS build.
        const q = cachedExports(path.join(root, "cjs", "src", "query.js"));
        ok = !!q && patchPostgresQuery(q.Query);
      } else {
        // better-sqlite3: Statement is a class of the native addon, which is in
        // the module cache once a database has been opened. Its Database.exec is
        // native too (the JS wrapper only forwards to it).
        // The native Statement class is only loaded at the first `new Database()`.
        // Until it is wrapped the driver counts nothing, so it is not "hooked".
        let statements = false;
        for (const addon of nativeAddons(root, keys, null)) {
          wrapQueryMethod(addon.Database && addon.Database.prototype, "exec", "sync");
          const st = addon.Statement && addon.Statement.prototype;
          for (const method of ["run", "get", "all", "iterate"])
            statements = wrapQueryMethod(st, method, "sync") || statements;
        }
        ok = statements;
      }
      if (ok) hookedAny = true;
    } catch (e) {
      note("query-hook", e);
    }
  }
}

// postgres.js 4 (ESM only: it is never in require.cache) publishes every query
// on the "postgres:query" tracing channel. A channel is global by name, so the
// subscription needs no module load. The start event runs in the caller's async
// context; the message holds the query text, which is not read here. Every query
// of the process reaches the channel from startup, so a request that saw an event
// has a complete count for this driver.
let pgChannel = null;
function subscribePostgresChannel() {
  const dc = require("node:diagnostics_channel");
  if (typeof dc.tracingChannel !== "function") return;
  const started = new WeakMap();
  pgChannel = dc.tracingChannel("postgres:query");
  pgChannel.subscribe({
    start(msg) {
      try {
        const ctx = als.getStore();
        hookedAny = true;
        if (!ctx || !msg || typeof msg !== "object") return;
        ctx.count++;
        ctx.channel = true;
        started.set(msg, { ctx, t0: performance.now() });
      } catch {}
    },
    asyncEnd(msg) {
      try {
        const s = msg && typeof msg === "object" ? started.get(msg) : null;
        if (!s) return;
        started.delete(msg);
        s.ctx.timeMs += performance.now() - s.t0;
      } catch {}
    },
  });
}

// postgres.js 3 loaded as ESM (import "postgres") is not in require.cache either
// and has no channel. A synchronous module load hook (Node 22.15+/23.5+) appends
// one statement to that package's src/query.js that hands the Query class back
// here. Only that one file is touched, only when it is the 3.x source, and any
// problem returns the module unchanged.
const ESM_SINK = Symbol.for("gitapprove.evidence.esm-sink");
function installEsmLoadHook() {
  const Module = require("node:module");
  if (typeof Module.registerHooks !== "function") return;
  Object.defineProperty(globalThis, ESM_SINK, {
    value: (kind, cls) => {
      try {
        if (kind === "postgres-query") patchPostgresQuery(cls);
      } catch (e) {
        note("query-hook", e);
      }
    },
    configurable: true,
  });
  Module.registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      try {
        if (
          result &&
          result.format === "module" &&
          result.source != null &&
          /\/node_modules\/postgres\/src\/query\.js$/.test(String(url))
        ) {
          const text =
            typeof result.source === "string"
              ? result.source
              : Buffer.from(result.source).toString("utf8");
          if (
            text.includes("export class Query extends Promise") &&
            !text.includes("diagnostics.js")
          )
            return {
              ...result,
              source:
                text +
                '\n;try{const f=globalThis[Symbol.for("gitapprove.evidence.esm-sink")];f&&f("postgres-query",Query)}catch{}\n',
            };
        }
      } catch {}
      return result;
    },
  });
}

function patchServerEmit(proto) {
  if (!proto || typeof proto.emit !== "function" || proto.emit[PATCHED]) return;
  const orig = proto.emit;
  const patched = function (event, req, res) {
    if (event !== "request" || !req || !res || typeof res.once !== "function")
      return orig.apply(this, arguments);
    let ctx = null;
    try {
      try {
        patchDrivers();
      } catch (e) {
        note("query-hook", e);
      }
      ctx = { count: 0, timeMs: 0 };
      const hookedAtStart = hookedAny;
      const genAtStart = patchGen;
      const started = performance.now();
      const method = String(req.method || "GET").toUpperCase();
      const target = String(req.url || "/").slice(0, 2000);
      let written = false;
      const finish = () => {
        if (written) return;
        written = true;
        try {
          if (serverRecords++ >= MAX_SERVER_RECORDS) return;
          const ended = performance.now();
          // A driver loaded during the request (a database opened lazily) was
          // hooked part way: calls before that were not counted.
          try {
            patchDrivers();
          } catch (e) {
            note("query-hook", e);
          }
          append(`perf-server-${PERF_RUN}-${process.pid}.ndjson`, {
            method,
            target,
            start: round3(ORIGIN + started),
            end: round3(ORIGIN + ended),
            queryCount: ctx.count,
            queryTimeMs: Math.round(ctx.timeMs),
            hooked: (hookedAtStart || ctx.channel === true) && patchGen === genAtStart,
          });
        } catch (e) {
          note("server-record", e);
        }
      };
      res.once("finish", finish);
      res.once("close", finish);
    } catch (e) {
      note("server-hook", e);
      ctx = null;
    }
    if (!ctx) return orig.apply(this, arguments);
    return als.run(ctx, () => orig.apply(this, arguments));
  };
  patched[PATCHED] = true;
  proto.emit = patched;
}
// Phase 1 keeps the process as the repository's tests expect it: the server
// hooks are only installed in a timing-only repetition.
try {
  if (PERF_RUN) {
    patchServerEmit(http.Server.prototype);
    patchServerEmit(https.Server.prototype);
    // http2 compatibility API: Http2Server and Http2SecureServer emit 'request'
    // with Http2ServerRequest/Response. The raw 'stream' API is not covered.
    try {
      const http2 = require("node:http2");
      patchServerEmit(Object.getPrototypeOf(http2.createServer()));
      patchServerEmit(Object.getPrototypeOf(http2.createSecureServer()));
    } catch (e) {
      note("server-hook", e);
    }
    try {
      subscribePostgresChannel();
    } catch (e) {
      note("query-hook", e);
    }
    try {
      installEsmLoadHook();
    } catch (e) {
      note("query-hook", e);
    }
  }
} catch (e) {
  note("server-hook", e);
}

// ---- the helpers' module names (see the header), for require and import alike.
try {
  const Module = require("node:module");
  if (typeof Module.registerHooks === "function") {
    const url = (file) => require("node:url").pathToFileURL(path.join(__dirname, file)).href;
    const helpers = {
      "gitapprove-evidence/stubs": url("evidence-stubs.cjs"),
      "gitapprove-evidence/setup": url("evidence-setup.cjs"),
    };
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (Object.hasOwn(helpers, specifier))
          return { url: helpers[specifier], format: "commonjs", shortCircuit: true };
        return nextResolve(specifier, context);
      },
    });
  }
} catch (e) {
  note("stubs-module", e);
}
