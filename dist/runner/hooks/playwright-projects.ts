// Which Playwright project runs each capture script. The runner's wrapper config
// (runner/src/run.ts) imports this from the checkout's .evidence directory and lays the
// assignment over the repository's own config, so a new file runs inside the project whose
// `use`, `storageState`, `dependencies` and `webServer` it needs, even when every project lists
// its spec files by name (a `testMatch` per project that no new file matches). The indexer uses
// the same matching to tell the agent which project each existing test belongs to.
//
// The rule, per script:
//   1. the projects its first-line directive names (`// gitapprove-evidence-project: review`),
//      which the authoring agent writes from write_test's `project` or the test it was based on;
//   2. else the first project whose own patterns (testDir, testMatch, testIgnore) match it;
//   3. else the first project with no testMatch of its own, then the first that depends on
//      other projects (such as a sign-in setup), then the first project.
// Projects other projects only depend on (a `setup`) are chosen only when named. A Chromium
// project is preferred: the sandbox has no other browser. The chosen project's testDir widens to
// reach the script, its testMatch becomes exactly the scripts placed in it, and its testIgnore and
// grep no longer exclude them. Projects not needed (neither chosen nor a dependency or teardown of
// a chosen one) are left out, so their setup does not run. With no projects, the top-level config
// gets the same treatment. Plain data in, plain data out: no imports beyond node:path.

import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

/** The first-line comment that names a script's project(s), comma separated. */
export const PROJECT_DIRECTIVE_RE = /^[ \t]*\/\/[ \t]*gitapprove-evidence-project:[ \t]*([^\n]*)$/m;
const DIRECTIVE_LINE_RE = /^[ \t]*\/\/[ \t]*gitapprove-evidence-project:[^\n]*\n?/gm;

/** The project names a script's directive gives, or null when it has none. */
export function projectDirective(content: string): string[] | null {
  const m = PROJECT_DIRECTIVE_RE.exec(content.split("\n").slice(0, 20).join("\n"));
  if (!m) return null;
  const names = m[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return names.length ? names : null;
}

/** The content with its directive set to `projects` (removed when empty). */
export function withProjectDirective(content: string, projects: readonly string[]): string {
  const body = content.replace(DIRECTIVE_LINE_RE, "");
  return projects.length ? `// gitapprove-evidence-project: ${projects.join(", ")}\n${body}` : body;
}

// ------------------------------------------------------------------ matching

/** Playwright's default testMatch. */
export const DEFAULT_TEST_MATCH = "**/*.@(spec|test).?(c|m)[jt]s?(x)";
const TEST_EXTENSIONS = new Set([
  ".js",
  ".ts",
  ".mjs",
  ".mts",
  ".cjs",
  ".cts",
  ".jsx",
  ".tsx",
  ".mjsx",
  ".mtsx",
  ".cjsx",
  ".ctsx",
]);

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A glob as Playwright's minimatch reads it (nocase, dot), for the patterns configs use: `**`,
 * `*`, `?`, `[...]`, `{a,b}` and the extglobs `@()`, `?()`, `*()`, `+()`, `!()`.
 */
export function globToRegExp(glob: string): RegExp {
  const g = glob.startsWith("**/") || glob.startsWith("/") ? glob : `**/${glob}`;
  return new RegExp(`^${globBody(g)}$`, "i");
}

function globBody(g: string): string {
  let out = "";
  const groups: string[] = [];
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    const next = g[i + 1];
    if ("@?*+!".includes(c) && next === "(") {
      groups.push(c);
      out += c === "!" ? "(?:(?!" : "(?:";
      i++;
      continue;
    }
    if (c === ")" && groups.length) {
      const kind = groups.pop();
      out += kind === "!" ? ")[^/]*)" : kind === "@" ? ")" : kind === "?" ? ")?" : `)${kind}`;
      continue;
    }
    if (c === "|" && groups.length) {
      out += "|";
      continue;
    }
    if (c === "*" && next === "*") {
      const slash = g[i + 2] === "/";
      out += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
      continue;
    }
    if (c === "*") {
      out += "[^/]*";
      continue;
    }
    if (c === "?") {
      out += "[^/]";
      continue;
    }
    if (c === "[") {
      const end = g.indexOf("]", i + 1);
      if (end > i) {
        out += `[${g
          .slice(i + 1, end)
          .replace(/^!/, "^")
          .replace(/\\/g, "\\\\")}]`;
        i = end;
        continue;
      }
    }
    if (c === "{") {
      const end = g.indexOf("}", i + 1);
      if (end > i) {
        out += `(?:${g
          .slice(i + 1, end)
          .split(",")
          .map((p) => globBody(p))
          .join("|")})`;
        i = end;
        continue;
      }
    }
    out += reEscape(c);
  }
  return out;
}

/** A config pattern as the matcher reads it: a RegExp, or a glob string. */
export type Pattern = RegExp | string;

function asList(p: unknown): Pattern[] {
  const list = Array.isArray(p) ? p : p === undefined || p === null ? [] : [p];
  return list.filter((x): x is Pattern => typeof x === "string" || x instanceof RegExp);
}

/** Whether a file (absolute, forward slashes) matches any of the patterns. */
export function matchesAny(patterns: unknown, absFile: string): boolean {
  const file = absFile.split(sep).join("/");
  for (const p of asList(patterns)) {
    if (p instanceof RegExp) {
      p.lastIndex = 0;
      if (p.test(file)) return true;
    } else if (globToRegExp(p).test(file)) return true;
  }
  return false;
}

/** A pattern as text for a person (or a model) to read. */
export function patternText(p: unknown): string {
  const list = asList(p);
  if (list.length === 0) return "none";
  return list.map((x) => (x instanceof RegExp ? String(x) : JSON.stringify(x))).join(", ");
}

// ------------------------------------------------------------------ placement

/** What a config looks like to the placement (the fields it reads; the rest is carried over). */
export interface ProjectLike {
  name?: string;
  testDir?: string;
  testMatch?: unknown;
  testIgnore?: unknown;
  dependencies?: string[];
  teardown?: string;
  grep?: unknown;
  grepInvert?: unknown;
  default?: boolean;
  use?: {
    browserName?: string;
    defaultBrowserType?: string;
    storageState?: unknown;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}
export interface ConfigLike extends ProjectLike {
  projects?: ProjectLike[];
}

export interface ScriptPlacement {
  /** Repository-relative path. */
  file: string;
  /** The projects that run it ("" names the top-level config when it has no projects). */
  projects: string[];
  /** Why: a sentence for the agent. */
  reason: string;
  /** Names its directive gave that are not projects of this config. */
  unknown: string[];
}

export interface ProjectView {
  name: string;
  testDir: string;
  testMatch: string;
  testIgnore: string;
  dependencies: string[];
  /** Projects that depend on this one. */
  dependencyOf: string[];
  signedIn: boolean;
  /** Scripts its own patterns already matched. */
  matched: string[];
}

export interface Assignment {
  mode: "projects" | "top-level";
  scripts: ScriptPlacement[];
  projects: ProjectView[];
}

/** A regex that matches nothing (a grepInvert that excludes no test). */
const NOTHING = /(?!)/;
const EVERYTHING = /(?:)/;

function isChromium(p: ProjectLike): boolean {
  const b = p.use?.browserName ?? p.use?.defaultBrowserType;
  return b === undefined || b === "chromium";
}

/** The common ancestor of repository-relative directories ("" is the root). */
function commonDir(dirs: string[]): string {
  const parts = dirs.map((d) => (d === "" || d === "." ? [] : d.split("/")));
  const first = parts[0] ?? [];
  let n = first.length;
  for (const p of parts) {
    let i = 0;
    while (i < n && i < p.length && p[i] === first[i]) i++;
    n = i;
  }
  return first.slice(0, n).join("/");
}

const toPosix = (p: string) => p.split(sep).join("/");

/** How a config's projects pick files, as Playwright resolves them against `root` (the config's directory). */
function matchers(config: ConfigLike, root: string) {
  const abs = (f: string) => toPosix(resolve(root, f));
  const testDirOf = (p: ProjectLike) => {
    const d = p.testDir ?? config.testDir;
    return typeof d === "string" ? (isAbsolute(d) ? d : resolve(root, d)) : root;
  };
  const matchOf = (p: ProjectLike) =>
    p.testMatch !== undefined ? p.testMatch : (config.testMatch ?? DEFAULT_TEST_MATCH);
  const ignoreOf = (p: ProjectLike) =>
    p.testIgnore !== undefined ? p.testIgnore : (config.testIgnore ?? []);
  const ownMatch = (p: ProjectLike, file: string) => {
    const a = abs(file);
    const dir = toPosix(testDirOf(p));
    if (!(a === dir || a.startsWith(`${dir}/`))) return false;
    if (!TEST_EXTENSIONS.has(a.slice(a.lastIndexOf(".")))) return false;
    return matchesAny(matchOf(p), a) && !matchesAny(ignoreOf(p), a);
  };
  return { testDirOf, matchOf, ignoreOf, ownMatch };
}

/**
 * The projects whose own patterns (testDir, testMatch, testIgnore) match a repository-relative
 * file: what Playwright would run it in. "" stands for the top-level config of one with no projects.
 */
export function ownProjects(config: ConfigLike, rootDir: string, file: string): string[] {
  const { ownMatch } = matchers(config, rootDir);
  const list = Array.isArray(config.projects) ? config.projects : [];
  if (list.length === 0) return ownMatch(config, file) ? [""] : [];
  return list
    .map((p, i) => (ownMatch(p, file) ? (typeof p.name === "string" ? p.name : `#${i + 1}`) : null))
    .filter((n): n is string => n !== null);
}

/**
 * Place the scripts in the config's projects and return the config that runs them there.
 * `rootDir` is the directory of the config file (what Playwright resolves testDir against), which
 * is also the root the script paths are relative to.
 */
export function placeScripts(
  config: ConfigLike,
  opts: { rootDir: string; scripts: Array<{ file: string; projects: string[] | null }> },
): { config: ConfigLike; assignment: Assignment } {
  const root = opts.rootDir;
  const relDir = (d: string) => {
    const r = toPosix(relative(root, d));
    return r;
  };
  const scriptRe = (file: string) =>
    new RegExp(`(?:^|[\\\\/])${toPosix(file).split("/").map(reEscape).join("[\\\\/]")}$`);
  const { testDirOf, matchOf, ignoreOf, ownMatch } = matchers(config, root);
  // A testDir that reaches the scripts: undefined when the project's own already does (it is left
  // as written), else the common ancestor, relative to the config's directory as Playwright reads it.
  const widen = (p: ProjectLike, files: string[]): string | undefined => {
    const own = relDir(testDirOf(p));
    const dirs = files.map((f) => toPosix(dirname(f))).map((d) => (d === "." ? "" : d));
    const outside = own.startsWith("..") || isAbsolute(own);
    if (!outside && dirs.every((d) => own === "" || d === own || d.startsWith(`${own}/`)))
      return undefined;
    // A testDir outside the root (`../tests`) cannot be widened by name: use the root.
    const common = outside ? "" : commonDir([own, ...dirs]);
    return common === "" ? "." : `./${common}`;
  };

  const list = Array.isArray(config.projects)
    ? config.projects.filter((p): p is ProjectLike => !!p && typeof p === "object")
    : [];
  if (list.length === 0) {
    const files = opts.scripts.map((s) => s.file);
    const scripts: ScriptPlacement[] = opts.scripts.map((s) => ({
      file: s.file,
      projects: [""],
      reason: s.projects?.length
        ? "the config has no projects, so it runs with the top-level config (the directive is ignored)"
        : "the config has no projects, so it runs with the top-level config",
      unknown: s.projects ?? [],
    }));
    const next: ConfigLike = { ...config };
    delete next.projects;
    if (files.length) {
      const dir = widen(config, files);
      if (dir !== undefined) next.testDir = dir;
      next.testMatch = files.map(scriptRe);
      next.testIgnore = [];
      next.grep = EVERYTHING;
      next.grepInvert = NOTHING;
    }
    return {
      config: next,
      assignment: {
        mode: "top-level",
        scripts,
        projects: [
          {
            name: "",
            testDir: relDir(testDirOf(config)) || ".",
            testMatch: patternText(matchOf(config)),
            testIgnore: patternText(ignoreOf(config)),
            dependencies: [],
            dependencyOf: [],
            signedIn: config.use?.storageState !== undefined,
            matched: files.filter((f) => ownMatch(config, f)),
          },
        ],
      },
    };
  }

  const names = list.map((p, i) => (typeof p.name === "string" ? p.name : `#${i + 1}`));
  const byName = new Map(names.map((n, i) => [n, list[i]] as const));
  const dependedOn = new Set<string>();
  for (const p of list) {
    for (const d of p.dependencies ?? []) dependedOn.add(d);
    if (typeof p.teardown === "string") dependedOn.add(p.teardown);
  }
  const leaves = list.filter((_, i) => !dependedOn.has(names[i]));
  const pool = leaves.length ? leaves : list;
  const ranked = [...pool.filter(isChromium), ...pool.filter((p) => !isChromium(p))];
  const nameOf = (p: ProjectLike) => names[list.indexOf(p)];

  const placements: ScriptPlacement[] = [];
  for (const s of opts.scripts) {
    const asked = s.projects ?? [];
    const known = asked.filter((n) => byName.has(n));
    const unknown = asked.filter((n) => !byName.has(n));
    if (known.length) {
      placements.push({
        file: s.file,
        projects: known,
        reason: `its directive names ${known.join(", ")}`,
        unknown,
      });
      continue;
    }
    const miss = unknown.length
      ? ` (its directive names ${unknown.join(", ")}, not a project here)`
      : "";
    const own = ranked.find((p) => ownMatch(p, s.file));
    const pick =
      own ??
      ranked.find((p) => p.testMatch === undefined) ??
      ranked.find((p) => (p.dependencies ?? []).length > 0) ??
      ranked[0];
    const why = own
      ? "its patterns match the file"
      : pick.testMatch === undefined
        ? "no project's patterns match the file, and it is the first with no testMatch of its own"
        : (pick.dependencies ?? []).length > 0
          ? `no project's patterns match the file, and it is the first that depends on other projects (${(pick.dependencies ?? []).join(", ")})`
          : "no project's patterns match the file, and it is the first project";
    placements.push({
      file: s.file,
      projects: [nameOf(pick)],
      reason: `${why}${miss}`,
      unknown,
    });
  }

  const targets = new Map<string, string[]>();
  for (const pl of placements)
    for (const n of pl.projects) targets.set(n, [...(targets.get(n) ?? []), pl.file]);
  // Everything the targets need: their dependencies and teardowns, transitively.
  const keep = new Set<string>();
  const visit = (n: string) => {
    if (keep.has(n)) return;
    keep.add(n);
    const p = byName.get(n);
    for (const d of p?.dependencies ?? []) visit(d);
    if (typeof p?.teardown === "string") visit(p.teardown);
  };
  for (const n of targets.keys()) visit(n);
  // A target another kept project depends on keeps its own tests too (they are that one's setup).
  const neededAsDependency = new Set<string>();
  for (const n of keep) {
    const p = byName.get(n);
    for (const d of p?.dependencies ?? []) neededAsDependency.add(d);
    if (typeof p?.teardown === "string") neededAsDependency.add(p.teardown);
  }

  const projects: ProjectLike[] = [];
  list.forEach((p, i) => {
    const n = names[i];
    if (!keep.has(n)) return;
    const files = targets.get(n);
    if (!files) {
      projects.push(p);
      return;
    }
    const own = neededAsDependency.has(n) ? asList(matchOf(p)) : [];
    const dir = widen(p, files);
    projects.push({
      ...p,
      ...(dir !== undefined ? { testDir: dir } : {}),
      testMatch: [...own, ...files.map(scriptRe)],
      testIgnore: [],
      grep: EVERYTHING,
      grepInvert: NOTHING,
      default: true,
    });
  });

  const views: ProjectView[] = list.map((p, i) => ({
    name: names[i],
    testDir: relDir(testDirOf(p)) || ".",
    testMatch: patternText(matchOf(p)),
    testIgnore: patternText(ignoreOf(p)),
    dependencies: [...(p.dependencies ?? [])],
    dependencyOf: names.filter((_, j) => (list[j].dependencies ?? []).includes(names[i])),
    signedIn: p.use?.storageState !== undefined,
    matched: opts.scripts.map((s) => s.file).filter((f) => ownMatch(p, f)),
  }));
  return {
    config: { ...config, projects },
    assignment: { mode: "projects", scripts: placements, projects: views },
  };
}

/** One line per project, for the agent: how the config's projects pick their files. */
export function describeProjects(a: Assignment): string[] {
  if (a.mode === "top-level") {
    const p = a.projects[0];
    return [
      `The Playwright config has no projects: testDir ${p.testDir}, testMatch ${p.testMatch}, testIgnore ${p.testIgnore}.`,
    ];
  }
  return a.projects.map(
    (p) =>
      `project ${p.name}: testDir ${p.testDir}, testMatch ${p.testMatch}${p.testIgnore !== "none" ? `, testIgnore ${p.testIgnore}` : ""}${p.dependencies.length ? `, depends on ${p.dependencies.join(", ")}` : ""}${p.dependencyOf.length ? `, a dependency of ${p.dependencyOf.join(", ")}` : ""}${p.signedIn ? ", has a storageState (signed in)" : ""}`,
  );
}

/**
 * Why Playwright collected no test from a script, for the agent: where it was placed and why,
 * and whether the project's own patterns would have matched it.
 */
export function describeUncollected(a: Assignment, file: string): string {
  const pl = a.scripts.find((s) => s.file === file);
  if (!pl)
    return `Playwright collected no test from ${file}: it was not passed to the Playwright run.`;
  const where =
    a.mode === "top-level"
      ? "the top-level config (the config has no projects)"
      : `project ${pl.projects.join(", ")}`;
  const own = a.projects.filter((p) => p.matched.includes(file)).map((p) => p.name || "top-level");
  return [
    `Playwright collected no test from ${file}, placed in ${where} (${pl.reason}; GitApprove widened its testDir and testMatch to include the file).`,
    "So the file failed to load (see the error) or defines no test: call test() at the top level, imported from @playwright/test.",
    own.length ? `The config's own patterns match it in ${own.join(", ")}.` : "",
    pl.unknown.length ? `Not projects here: ${pl.unknown.join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}
