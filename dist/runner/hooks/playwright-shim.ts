// Replaces `@playwright/test` (through a tsconfig `paths` entry written by the
// runner) so unmodified tests record screenshots at capture points (plan
// section 8): after each main-frame navigation, after a non-GET request
// finishes, and at test end. With each screenshot it keeps the page's text and ARIA
// snapshot (readPageSnapshot), so what a picture shows can be checked as text. It also keeps what the authoring agent reads when a
// run did not show what it should (lib/evidence/agent-logs.ts): the page's console,
// uncaught page errors and failed requests (browser-<pid>.ndjson), and requests to
// hosts outside loopback that failed or the sandbox refused (egress-<pid>.ndjson). It lives in test configuration only; application
// code and test files are never edited. A failure in the hook is recorded and
// never changes what the test does or asserts.
import { appendFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import type * as RealPlaywright from "@playwright/test";

// The tsconfig `paths` entry that points `@playwright/test` at this file also
// applies to anything that resolves that name through Node's resolver, so the
// real package is found by walking up to its directory instead. `playwright/test`
// is a dependency of `@playwright/test`, which a strict package layout does not
// hoist, so it is required from the real package's own location.
function findPackageDir(): string {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", "@playwright", "test");
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(dir) === dir) break;
  }
  // A repository with no Playwright of its own runs GitApprove's (runner/src/run.ts).
  const builtin = process.env.EVIDENCE_BUILTIN_PLAYWRIGHT;
  const candidate = builtin ? join(builtin, "node_modules", "@playwright", "test") : null;
  if (candidate && existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
  throw new Error("@playwright/test is not installed");
}
const real = createRequire(join(findPackageDir(), "package.json"))(
  "playwright/test",
) as typeof RealPlaywright;

export const expect = real.expect;
export const devices = real.devices;
export const defineConfig = real.defineConfig;
export const mergeTests = real.mergeTests;
export const mergeExpects = real.mergeExpects;
export const request = real.request;
export const errors = real.errors;
export const selectors = real.selectors;
export const chromium = real.chromium;
export const firefox = real.firefox;
export const webkit = real.webkit;
export type * from "@playwright/test";

const DIR = process.env.EVIDENCE_ARTIFACT_DIR ?? "";
const RAW = join(DIR, "raw");
const MAX_CAPTURES_PER_TEST = 12;
// Set only in a timing-only repetition (docs/evidence-performance-plan.md section
// 5): the same capture bookkeeping runs, but no screenshot is taken and the step
// timings go to perf-pw-<run>-<pid>.ndjson. Phase 1 measures nothing (no init
// script, no timing evaluate): it is the warmup and its timings are discarded.
const PERF_RUN = process.env.EVIDENCE_PERF_RUN ?? "";
// A screen recording of each test (the wrapper config turns Playwright's video on).
const RECORD = process.env.EVIDENCE_RECORD_VIDEO === "1" && !PERF_RUN;
const STEP_CAP_MS = 30_000;

// Sums `longtask` entries on a window property; read and reset at each capture.
const LONG_TASK_SCRIPT = () => {
  try {
    const w = window as unknown as { __evidenceLongTaskMs?: number };
    if (w.__evidenceLongTaskMs !== undefined) return;
    w.__evidenceLongTaskMs = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) w.__evidenceLongTaskMs! += entry.duration;
    }).observe({ type: "longtask", buffered: true });
  } catch {
    // longtask is not supported here: the value stays undefined and reads as null
  }
};

// An error's message can carry the whole URL it failed on (userinfo, query, fragment:
// a token in any of them). Egress/failure records keep a sanitized message: URLs lose
// userinfo, query and fragment, a bare query/fragment and a credential assignment are
// dropped/redacted (the same rule as runner/hooks/node-http.cjs).
function sanitizeErrorText(text: unknown): string {
  let s = String(text ?? "");
  s = s.replace(/\b([a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>()[\]{}]+/gi, (m, scheme?: string) => {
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

function note(where: string, err: unknown) {
  try {
    mkdirSync(RAW, { recursive: true });
    appendFileSync(
      // In a repetition the notes stay apart so they cannot crowd out phase 1's.
      join(RAW, PERF_RUN ? `perf-failures-${PERF_RUN}.ndjson` : "failures.ndjson"),
      JSON.stringify({
        where,
        reason: sanitizeErrorText((err as Error)?.message ?? err).slice(0, 400),
      }) + "\n",
    );
  } catch {
    // nothing more to do
  }
}

let counter = 0;
let dialogSeq = 0;

/**
 * The page's text and ARIA snapshot at a screenshot, each written whole to a file beside it
 * (`<shot>.txt`, `<shot>.aria.yml`); the record names the files. The text is the body's
 * `innerText` (what is rendered, including what is scrolled out of the viewport); the ARIA snapshot
 * is Playwright's YAML of roles, names and states (`[disabled]`, `[checked]`). collect.ts reads
 * them back with its own bounds.
 */
async function readPageSnapshot(
  page: RealPlaywright.Page,
  shot: string,
): Promise<{ textFile?: string; ariaFile?: string }> {
  const out: { textFile?: string; ariaFile?: string } = {};
  const body = page.locator("body");
  try {
    const text = await body.innerText({ timeout: 2000 });
    const file = `${shot}.txt`;
    writeFileSync(join(RAW, file), text);
    out.textFile = file;
  } catch (e) {
    note("page-text", e);
  }
  // Playwright before 1.49 has no ARIA snapshot: the screenshot keeps its text only, without a
  // note for every capture (collect.ts marks the snapshot unavailable).
  if (typeof (body as { ariaSnapshot?: unknown }).ariaSnapshot !== "function") return out;
  try {
    const aria = await body.ariaSnapshot({ timeout: 2000 });
    const file = `${shot}.aria.yml`;
    writeFileSync(join(RAW, file), aria);
    out.ariaFile = file;
  } catch (e) {
    note("aria-snapshot", e);
  }
  return out;
}

// ---- declared stubs (lib/evidence/authoring/stubs.ts): what a script intercepts, observed.
// Each route a test registers on its page or context, on a page or context it creates itself
// (context.newPage, browser.newContext/newPage, a popup), or as a WebSocket route, is recorded
// with the requests its handler answered (fulfill) or aborted itself; a request it passed on
// (continue, fallback) is not counted. A HAR route's answered requests are not observed
// (Playwright serves them itself): only its registration is recorded. At most 10 distinct URLs
// per route are kept, without their queries, loopback ones first (the agent's changed-route
// check reads those; an external URL never evicts a loopback one). The agent compares these
// with the script's declarations and the routes the change reaches.
interface RouteUse {
  pattern: string;
  hits: number;
  urls: string[];
}
const describePattern = (p: unknown): string =>
  (typeof p === "string"
    ? p
    : p instanceof RegExp
      ? String(p)
      : typeof p === "function"
        ? "(a function)"
        : String(p)
  ).slice(0, 300);

// ---- what the page logged and what it could not reach (phase 1 only)
/**
 * Bytes of one process's browser events on the instance's disk (lib/evidence/agent-logs.ts
 * RAW_LOG_MAX_BYTES, mirrored: the shim imports nothing of GitApprove's). Every event is recorded
 * until then; past it one "capped" record says the rest was not.
 */
const RAW_LOG_MAX_BYTES = 512 * 1024 * 1024;
let browserBytes = 0;
const isLoopbackHost = (h: string) => {
  const x = h.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    x === "localhost" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(x) ||
    x === "::1" ||
    x === "0.0.0.0" ||
    x.endsWith(".localhost")
  );
};
/** A URL without its query and fragment (a query can carry a credential). */
const bareUrl = (u: string) => {
  try {
    const x = new URL(u);
    return `${x.protocol}//${x.host}${x.pathname}`.slice(0, 500);
  } catch {
    return String(u).split(/[?#]/)[0].slice(0, 500);
  }
};
function appendRaw(name: string, rec: object) {
  appendRawLine(name, JSON.stringify(rec) + "\n");
}
function appendRawLine(name: string, line: string) {
  try {
    mkdirSync(RAW, { recursive: true });
    appendFileSync(join(RAW, name), line);
  } catch (e) {
    note("browser-log", e);
  }
}
/** Requests a script's own route handler aborted: not failures of the page. */
const ABORTED = new WeakSet<object>();

/** The running test's route uses (workers: 1): a browser is shared across tests, so a route
 * registered on a context or page it creates is filed under the test running at the time. */
let activeRouteUses: RouteUse[] | null = null;

function recordRouteUrl(use: RouteUse, raw: string) {
  const url = bareUrl(raw).slice(0, 300);
  if (use.urls.includes(url)) return;
  if (use.urls.length < 10) {
    use.urls.push(url);
    return;
  }
  let local = false;
  try {
    local = isLoopbackHost(new URL(url).hostname);
  } catch {}
  if (!local) return;
  const i = use.urls.findIndex((u) => {
    try {
      return !isLoopbackHost(new URL(u).hostname);
    } catch {
      return true;
    }
  });
  if (i >= 0) use.urls[i] = url;
}

function spyRoute(route: object, use: RouteUse): object {
  return new Proxy(route, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj);
      if (typeof value !== "function") return value;
      if (prop === "fulfill" || prop === "abort")
        return (...args: unknown[]) => {
          try {
            use.hits++;
            if (prop === "abort") ABORTED.add((obj as { request(): object }).request());
            recordRouteUrl(use, (obj as { request(): { url(): string } }).request().url());
          } catch {
            // the count is a record, never a reason to fail
          }
          return value.apply(obj, args);
        };
      return value.bind(obj);
    },
  });
}

type Routable = {
  route?: (...a: unknown[]) => Promise<unknown>;
  unroute?: (...a: unknown[]) => Promise<unknown>;
  routeFromHAR?: (...a: unknown[]) => Promise<unknown>;
  routeWebSocket?: (...a: unknown[]) => Promise<unknown>;
  newPage?: (...a: unknown[]) => Promise<unknown>;
  newContext?: (...a: unknown[]) => Promise<unknown>;
  context?: () => Routable;
};
const TRACKED = Symbol.for("gitapprove.evidence.routes");
function trackRoutes(owner: Routable, uses: RouteUse[]) {
  const o = owner as Routable & { [TRACKED]?: RouteUse[] };
  if (o[TRACKED]) return;
  o[TRACKED] = uses;
  const wrapped = new WeakMap<object, unknown>();
  const sink = () => activeRouteUses ?? uses;
  // A browser has no route of its own: only the pages and contexts it creates are tracked.
  if (typeof owner.route === "function") {
    const route = owner.route.bind(owner);
    owner.route = (url: unknown, handler: unknown, ...rest: unknown[]) => {
      const use: RouteUse = { pattern: describePattern(url), hits: 0, urls: [] };
      sink().push(use);
      let h = handler;
      if (typeof handler === "function") {
        h = (r: object, ...more: unknown[]) =>
          (handler as (...a: unknown[]) => unknown)(spyRoute(r, use), ...more);
        wrapped.set(handler, h);
      }
      return route(url, h, ...rest);
    };
  }
  if (owner.unroute) {
    const unroute = owner.unroute.bind(owner);
    owner.unroute = (url: unknown, handler?: unknown) =>
      unroute(url, typeof handler === "function" ? (wrapped.get(handler) ?? handler) : handler);
  }
  if (owner.routeFromHAR) {
    const fromHar = owner.routeFromHAR.bind(owner);
    owner.routeFromHAR = (har: unknown, ...rest: unknown[]) => {
      sink().push({ pattern: `HAR ${describePattern(har)}`, hits: 0, urls: [] });
      return fromHar(har, ...rest);
    };
  }
  if (owner.routeWebSocket) {
    const routeWs = owner.routeWebSocket.bind(owner);
    owner.routeWebSocket = (url: unknown, handler: unknown, ...rest: unknown[]) => {
      const use: RouteUse = { pattern: `WebSocket ${describePattern(url)}`, hits: 0, urls: [] };
      sink().push(use);
      let h = handler;
      if (typeof handler === "function")
        h = (ws: { url(): string }, ...more: unknown[]) => {
          try {
            use.hits++;
            recordRouteUrl(use, ws.url());
          } catch {
            // the count is a record, never a reason to fail
          }
          return (handler as (...a: unknown[]) => unknown)(ws, ...more);
        };
      return routeWs(url, h, ...rest);
    };
  }
  // Pages and contexts the script creates itself: their routes are observed too.
  for (const name of ["newPage", "newContext"] as const) {
    const make = owner[name];
    if (typeof make !== "function") continue;
    const bound = make.bind(owner);
    owner[name] = async (...a: unknown[]) => {
      const created = (await bound(...a)) as Routable;
      try {
        trackRoutes(created, uses);
        const ctx = typeof created.context === "function" ? created.context() : null;
        if (ctx && ctx !== created) trackRoutes(ctx, uses);
      } catch (e) {
        note("routes", e);
      }
      return created;
    };
  }
}

// A capture runs while the test carries on, so a click the test makes right
// after a navigation can land before the screenshot is taken and leave a hover
// or pressed state in the picture. That is test timing, not application
// behavior, and it shows up as a difference between two runs of the same code.
// So the test is held at its next interaction until the captures already
// requested have finished. This is an ordering barrier, not a wait: nothing is
// delayed beyond the screenshots themselves.
const ACTIONS = new Set([
  "click",
  "dblclick",
  "fill",
  "press",
  "type",
  "pressSequentially",
  "check",
  "uncheck",
  "setChecked",
  "selectOption",
  "setInputFiles",
  "tap",
  "hover",
  "dragTo",
  "focus",
  "blur",
  "clear",
  "dispatchEvent",
  "goto",
  "reload",
  "goBack",
  "goForward",
]);
const DERIVE = new Set([
  "locator",
  "getByRole",
  "getByText",
  "getByLabel",
  "getByPlaceholder",
  "getByAltText",
  "getByTitle",
  "getByTestId",
  "first",
  "last",
  "nth",
  "filter",
  "and",
  "or",
  "frameLocator",
  "mainFrame",
  "frame",
]);

function guarded<T extends object>(target: T, drain: () => Promise<void>, onAction: () => void): T {
  return new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj);
      // `constructor` stays unbound: older Playwright releases (1.50 and earlier checked) tell a
      // Locator by its constructor's name, which binding would turn into "bound Locator".
      if (typeof value !== "function" || typeof prop !== "string" || prop === "constructor")
        return value;
      if (ACTIONS.has(prop)) {
        return async (...args: unknown[]) => {
          await drain();
          // After the ordering barrier, so waiting for earlier captures is not
          // counted as the action's time.
          onAction();
          return value.apply(obj, args);
        };
      }
      if (DERIVE.has(prop)) {
        return (...args: unknown[]) => {
          const result = value.apply(obj, args);
          return result && typeof result === "object" ? guarded(result, drain, onAction) : result;
        };
      }
      return value.bind(obj);
    },
  });
}

// ---- the app's state between scripts (hooks/state-snapshot.cjs). Each authored script (a
// reserved gitapprove-evidence path) starts from the state the invocation started from: the
// runner restored the state after setup before it, and the first authored script's start (after
// any dependency project) is copied and given back to every later one. It happens at the script's
// first hook or test, before anything of the script runs. A failure is noted and the script runs.
const STATE_DIR = process.env.EVIDENCE_STATE_DIR ?? "";
const STATE_RUN = process.env.EVIDENCE_STATE_RUN ?? "";
const STATE_HOOK = process.env.EVIDENCE_STATE_HOOK ?? "";
type StateHook = {
  resetForScript(
    repo: string,
    dir: string,
    run: string,
    file: string,
  ): Promise<{ restored: boolean; problems?: string[] } | null>;
};
let stateHook: StateHook | null | undefined;
async function resetStateFor(file: string | undefined): Promise<void> {
  if (!STATE_DIR || !STATE_RUN || !STATE_HOOK || !file || !/gitapprove-evidence/.test(file)) return;
  try {
    stateHook ??= createRequire(STATE_HOOK)(STATE_HOOK) as StateHook;
    const r = await stateHook.resetForScript(
      process.cwd(),
      STATE_DIR,
      STATE_RUN,
      file.replace(process.cwd() + "/", ""),
    );
    for (const p of r?.problems ?? []) note("state", `state reset failed: ${p}`);
  } catch (e) {
    stateHook = stateHook ?? null;
    note("state", e);
  }
}
type HookFn = (...a: unknown[]) => unknown;
/** A hook of an authored script resets the state first; Playwright still reads the hook's own parameters. */
function withStateReset(fn: unknown): unknown {
  if (typeof fn !== "function") return fn;
  const wrapped = async function (this: unknown, ...a: unknown[]) {
    const info = a.find(
      (x): x is { file?: string } => !!x && typeof x === "object" && "file" in (x as object),
    );
    await resetStateFor(info?.file);
    return (fn as HookFn).apply(this, a);
  };
  // Playwright reads which fixtures a hook asks for from its source text.
  Object.defineProperty(wrapped, "toString", { value: () => (fn as HookFn).toString() });
  return wrapped;
}

const extended = real.test.extend<{ _evidenceHttp: void; _evidenceState: void }>({
  // The state reset for a script whose first test runs before any hook of its own.
  _evidenceState: [
    // Playwright reads the fixture's parameters from its source: it must destructure.
    async ({}, use, info) => {
      await resetStateFor(info.file);
      await use();
    },
    { auto: true },
  ],
  // The test file the HTTP hook (node-http.cjs, preloaded with EVIDENCE_HTTP_TEST_GLOBAL) records a
  // request under: a script's `request` fixture (APIRequestContext) calls the app from this
  // worker through Node's http module, so its exchanges are captured like a node:test script's.
  _evidenceHttp: [
    // Playwright reads the fixture's parameters from its source: it must destructure.
    async ({}, use, info) => {
      const g = globalThis as { __EVIDENCE_TEST_FILE?: string };
      g.__EVIDENCE_TEST_FILE = info.file ? info.file.replace(process.cwd() + "/", "") : undefined;
      try {
        await use();
      } finally {
        g.__EVIDENCE_TEST_FILE = undefined;
      }
    },
    { auto: true },
  ],
  page: async ({ page }, use, info) => {
    if (!DIR) return use(page);
    const testId = `${info.file ? info.file.replace(process.cwd() + "/", "") : "unknown"}::${info.title}`;
    const pending: Promise<unknown>[] = [];
    let step = 0;
    let taken = 0;
    // performance.now() at the start of the test's latest action; a navigation
    // capture takes it, so a navigation with no action since the previous one
    // has none.
    let lastActionAt: number | null = null;
    // performance.now() when the latest non-GET request finished: the trigger a
    // submit capture is timed from (not the action, and not the debounce).
    let lastSubmitFinishedAt: number | null = null;
    const routeUses: RouteUse[] = [];
    if (!PERF_RUN) {
      try {
        trackRoutes(page as unknown as Routable, routeUses);
        trackRoutes(page.context() as unknown as Routable, routeUses);
        page.context().on("page", (popup) => {
          try {
            trackRoutes(popup as unknown as Routable, routeUses);
          } catch (e) {
            note("routes", e);
          }
        });
        try {
          const browser = page.context().browser();
          if (browser) trackRoutes(browser as unknown as Routable, routeUses);
        } catch (e) {
          note("routes", e);
        }
      } catch (e) {
        note("routes", e);
      }
    }
    if (PERF_RUN) {
      try {
        await page.addInitScript(LONG_TASK_SCRIPT);
      } catch (e) {
        note("longtask", e);
      }
    }

    const pathOf = () => {
      try {
        return new URL(page.url()).pathname || "/";
      } catch {
        return "/";
      }
    };
    const queryOf = () => {
      try {
        const q = new URL(page.url()).searchParams;
        q.sort();
        return q.toString().slice(0, 300);
      } catch {
        return "";
      }
    };

    // A capture runs while the test carries on, so the page can move on before
    // the screenshot is taken. The route is read when the event happens, and a
    // capture whose page changed underneath it is dropped (and noted) instead of
    // being filed under the wrong route.
    // Set once teardown takes its last captures. Events Playwright delivers after that (a
    // request's `requestfinished` arriving after the test saw the page update, a late navigation)
    // must not schedule another capture: it would land in some runs and not others, and an
    // unpaired state reads as a difference between base and head.
    let ended = false;
    const capture = (stepKind: "navigation" | "submit" | "test-end") => {
      if (ended) return;
      if (taken >= MAX_CAPTURES_PER_TEST) return;
      taken++;
      const mine = step++;
      // Navigation: last action start to settle. Submit: the request's finish to
      // settle. Test end: no step to time.
      let actionAt: number | null = null;
      if (stepKind === "navigation") {
        actionAt = lastActionAt;
        lastActionAt = null;
      } else if (stepKind === "submit") {
        actionAt = lastSubmitFinishedAt;
        lastSubmitFinishedAt = null;
      }
      const route = pathOf();
      const query = queryOf();
      pending.push(
        (async () => {
          try {
            if (page.isClosed()) return;
            await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
            await page
              .evaluate(
                () =>
                  new Promise<void>((r) =>
                    requestAnimationFrame(() => requestAnimationFrame(() => r())),
                  ),
              )
              .catch(() => {});
            let stepDurationMs: number | null = null;
            let longTaskMs: number | null = null;
            if (PERF_RUN) {
              const settledAt = performance.now();
              stepDurationMs =
                actionAt === null
                  ? null
                  : Math.min(STEP_CAP_MS, Math.max(0, Math.round(settledAt - actionAt)));
              longTaskMs = await page
                .evaluate(() => {
                  const w = window as unknown as { __evidenceLongTaskMs?: number };
                  if (typeof w.__evidenceLongTaskMs !== "number") return null;
                  const v = w.__evidenceLongTaskMs;
                  w.__evidenceLongTaskMs = 0;
                  return v;
                })
                .then((v) => (typeof v === "number" ? Math.max(0, Math.round(v)) : null))
                .catch(() => null);
            }
            if (pathOf() !== route) {
              note("screenshot", `page moved on before the ${stepKind} capture of ${route}`);
              return;
            }
            if (PERF_RUN) {
              mkdirSync(RAW, { recursive: true });
              appendFileSync(
                join(RAW, `perf-pw-${PERF_RUN}-${process.pid}.ndjson`),
                JSON.stringify({
                  testId,
                  project: info.project.name,
                  step: mine,
                  stepKind,
                  route,
                  stepDurationMs,
                  longTaskMs,
                }) + "\n",
              );
              return;
            }
            const name = `shot-${process.pid}-${counter++}.png`;
            mkdirSync(RAW, { recursive: true });
            await page.screenshot({
              path: join(RAW, name),
              animations: "disabled",
              caret: "hide",
              // The test carries on while the capture runs, so a click it makes can
              // land first and leave a focus ring. Focus is test timing, not
              // behavior: leave it out of the picture.
              style:
                ":focus, :focus-visible { outline: none !important; box-shadow: none !important; }",
              scale: "css",
              timeout: 5000,
            });
            // What the screenshot shows, as text: the body's rendered text and its ARIA snapshot
            // (roles, names and states such as `disabled`), read right after the picture. Each is a
            // file of its own beside the screenshot; collect.ts bounds them and puts them in the
            // manifest. A read that fails leaves that one out, never the screenshot.
            const snap = await readPageSnapshot(page, name);
            if (pathOf() !== route) {
              note("screenshot", `page moved on during the ${stepKind} capture of ${route}`);
              return;
            }
            appendFileSync(
              join(RAW, `pw-${process.pid}.ndjson`),
              JSON.stringify({
                kind: "screenshot",
                testId,
                step: mine,
                stepKind,
                route,
                query,
                project: info.project.name,
                artifact: name,
                ...snap,
              }) + "\n",
            );
          } catch (e) {
            note("screenshot", e);
          }
        })(),
      );
    };

    if (!PERF_RUN) {
      const log = (kind: string, rec: Record<string, unknown>) => {
        // Every event is recorded; the process's file stops at RAW_LOG_MAX_BYTES (and says so).
        if (browserBytes > RAW_LOG_MAX_BYTES) return;
        const line = JSON.stringify({ kind, testId, page: pathOf(), ...rec }) + "\n";
        browserBytes += Buffer.byteLength(line);
        if (browserBytes > RAW_LOG_MAX_BYTES) {
          appendRaw(`browser-${process.pid}.ndjson`, { kind: "capped", bytes: RAW_LOG_MAX_BYTES });
          return;
        }
        appendRawLine(`browser-${process.pid}.ndjson`, line);
      };
      const egress = (req: { method(): string; url(): string }, error: string) => {
        try {
          const u = new URL(req.url());
          if (!/^https?:$|^wss?:$/.test(u.protocol) || isLoopbackHost(u.hostname)) return;
          const proto = u.protocol.replace(":", "");
          appendRaw(`egress-${process.pid}.ndjson`, {
            source: "browser",
            process: `page ${pathOf()}`,
            host: u.hostname.toLowerCase(),
            port: Number(u.port) || (proto === "https" || proto === "wss" ? 443 : 80),
            protocol: proto,
            method: req.method(),
            path: u.pathname.slice(0, 300),
            error: sanitizeErrorText(error).slice(0, 200),
            testFile: testId.split("::")[0],
          });
        } catch (e) {
          note("egress", e);
        }
      };
      try {
        page.on("console", (m) => {
          let where = "";
          try {
            const l = m.location();
            if (l?.url) where = ` (${bareUrl(l.url)}${l.lineNumber ? `:${l.lineNumber}` : ""})`;
          } catch {}
          log("console", { type: m.type(), text: `${m.text()}${where}` });
        });
        page.on("pageerror", (e) => {
          log("pageerror", { text: String(e?.stack || e?.message || e) });
        });
        page.on("requestfailed", (r) => {
          if (ABORTED.has(r)) return;
          const error = r.failure()?.errorText ?? "failed";
          log("requestfailed", { method: r.method(), url: bareUrl(r.url()), error });
          egress(r, error);
        });
        page.on("response", (r) => {
          const status = r.status();
          if (status < 400) return;
          log("response", { method: r.request().method(), url: bareUrl(r.url()), status });
          try {
            const h = r.headers();
            if (status === 403 && String(h["x-egress"] ?? "").toLowerCase() === "denied")
              egress(
                r.request(),
                `refused by the sandbox (${String(h["x-egress-reason"] ?? "no network").slice(0, 80)})`,
              );
          } catch {}
        });
      } catch (e) {
        note("browser-log", e);
      }
    }

    let submitTimer: ReturnType<typeof setTimeout> | undefined;
    let submitSeen = false;
    let submitTaken = false;
    try {
      page.on("request", (request) => {
        if (request.method() !== "GET" && !request.isNavigationRequest()) submitSeen = true;
      });
      // A native dialog (window.confirm, alert, prompt) never shows in a screenshot: its type and
      // message are recorded as a capture of method DIALOG on the page that opened it. With no
      // listener Playwright dismisses a dialog; this one must not change that, so when it is the
      // only listener it dismisses the dialog itself, and otherwise leaves it to the test's.
      if (!PERF_RUN)
        page.on("dialog", (dialog) => {
          try {
            const message = dialog.message();
            const body = JSON.stringify({ type: dialog.type(), message });
            mkdirSync(RAW, { recursive: true });
            appendFileSync(
              join(RAW, `dialog-${process.pid}.ndjson`),
              JSON.stringify({
                kind: "request-response",
                testFile: testId.split("::")[0],
                seq: 900_000 + dialogSeq++,
                method: "DIALOG",
                target: (() => {
                  try {
                    const u = new URL(page.url());
                    return `${u.pathname}${u.search}`;
                  } catch {
                    return "/";
                  }
                })(),
                hadAuth: false,
                requestContentType: "application/json",
                requestBody: JSON.stringify({ type: dialog.type() }),
                status: 200,
                responseHeaders: { "content-type": "application/json" },
                responseBody: body,
                responseBytes: Buffer.byteLength(body),
                truncated: false,
              }) + "\n",
            );
          } catch (e) {
            note("dialog", e);
          }
          const listeners = (page as unknown as { listenerCount(e: string): number }).listenerCount(
            "dialog",
          );
          if (listeners <= 1) dialog.dismiss().catch(() => {});
        });
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame() && frame.url() !== "about:blank") capture("navigation");
      });
      page.on("requestfinished", (request) => {
        if (request.method() === "GET" || request.isNavigationRequest()) return;
        if (ended) return;
        lastSubmitFinishedAt = performance.now();
        if (submitTimer) clearTimeout(submitTimer);
        submitTimer = setTimeout(() => {
          submitTimer = undefined;
          submitTaken = true;
          capture("submit");
        }, 300);
      });
    } catch (e) {
      note("listeners", e);
    }

    const drain = async () => {
      try {
        // A submit still waiting out its debounce is taken now, before the test acts again.
        if (submitTimer) {
          clearTimeout(submitTimer);
          submitTimer = undefined;
          submitTaken = true;
          capture("submit");
        }
        while (pending.length) await Promise.allSettled(pending.splice(0));
      } catch (e) {
        note("drain", e);
      }
    };
    activeRouteUses = routeUses;
    try {
      await use(
        guarded(page, drain, () => {
          lastActionAt = performance.now();
        }),
      );
    } finally {
      activeRouteUses = null;
    }

    try {
      // A submit that finished just before the test ended is captured now,
      // before the end-of-test shot, instead of being lost to the debounce.
      if (submitTimer || (submitSeen && !submitTaken)) {
        if (submitTimer) clearTimeout(submitTimer);
        submitTimer = undefined;
        submitTaken = true;
        capture("submit");
      }
      capture("test-end");
      ended = true;
      if (submitTimer) clearTimeout(submitTimer);
      submitTimer = undefined;
      await Promise.all(pending);
    } catch (e) {
      note("teardown", e);
    }

    if (routeUses.length) {
      try {
        mkdirSync(RAW, { recursive: true });
        appendFileSync(
          join(RAW, `stubs-${process.pid}.ndjson`),
          routeUses
            .slice(0, 50)
            .map((u) => JSON.stringify({ kind: "route", testId, ...u }))
            .join("\n") + "\n",
        );
      } catch (e) {
        note("routes", e);
      }
    }

    // The test's screen recording: saved once the page closes (Playwright
    // writes it then), with the route the test ended on.
    const video = RECORD ? page.video() : null;
    if (video) {
      const route = pathOf();
      const started = info.duration;
      try {
        const name = `video-${process.pid}-${counter++}.webm`;
        await page.close().catch(() => {});
        mkdirSync(RAW, { recursive: true });
        await video.saveAs(join(RAW, name));
        appendFileSync(
          join(RAW, `pw-${process.pid}.ndjson`),
          JSON.stringify({
            kind: "recording",
            testId,
            project: info.project.name,
            route,
            durationMs: Math.max(0, Math.round(started ?? 0)),
            artifact: name,
          }) + "\n",
        );
      } catch (e) {
        note("recording", e);
      }
    }
  },
});

// beforeAll and beforeEach of an authored script reset the state before their body runs (a
// beforeAll runs before the auto fixture above).
for (const hook of ["beforeAll", "beforeEach"] as const) {
  const original = extended[hook].bind(extended) as (...a: unknown[]) => unknown;
  (extended as unknown as Record<string, unknown>)[hook] = (...a: unknown[]) =>
    original(...a.map((x) => withStateReset(x)));
}
export const test = extended;
