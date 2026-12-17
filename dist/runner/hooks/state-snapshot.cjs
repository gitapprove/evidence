// The app's state between capture scripts (runner/README.md, "State between scripts").
//
// Every capture script starts from the same state: the state right after the repository's setup
// command (its seed), plus what a Playwright invocation's dependency projects (a sign-in setup)
// write. Without it one script's writes (an add-on turned on, members added) are the next script's
// starting state, and base and head start from different states when their scripts ran in a
// different order or failed at a different point.
//
// What is reset: SQLite databases in the checkout (files that start with the SQLite header), the
// state most apps that run in one instance keep. They are copied with SQLite's online backup, so a
// database an app server holds open is restored under it consistently, and its connections see
// the restored content. Other stores (a Postgres or Redis the setup starts) are not reset: the
// runner README says what a repository can do for those.
//
// It runs as the repository's user, never as the runner: from the runner as a child process
// (`node state-snapshot.cjs snapshot|restore <repo> <dir>`), and from the Playwright shim in the
// test worker (resetForScript), which restores before each authored script of an invocation.
// Plain CommonJS with no dependencies: the shim requires it by absolute path.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

/** Directories never searched: dependencies, VCS data and build output hold no app state. */
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "vendor",
  "target",
  "dist",
  "build",
  ".evidence",
  ".gradle",
  "coverage",
]);
/** Bounds of the search and the copies (a repository could hold anything). */
const MAX_DEPTH = 8;
const MAX_ENTRIES = 200_000;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const HEADER = Buffer.from("SQLite format 3\u0000", "latin1");
const MANIFEST = "state.json";

function isSqlite(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const b = Buffer.alloc(16);
    return fs.readSync(fd, b, 0, 16, 0) === 16 && b.equals(HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** SQLite databases under `repo` (relative paths), largest-first bounded by MAX_TOTAL_BYTES. */
function findDatabases(repo) {
  const found = [];
  const notes = [];
  let entries = 0;
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH || entries > MAX_ENTRIES) return;
    let list;
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (++entries > MAX_ENTRIES) {
        notes.push(`stopped searching after ${MAX_ENTRIES} entries`);
        return;
      }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full, depth + 1);
      } else if (e.isFile() && !/-(wal|shm|journal)$/.test(e.name)) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          continue;
        }
        if (size >= 512 && isSqlite(full)) found.push({ rel: path.relative(repo, full), size });
      }
    }
  };
  walk(repo, 0);
  let total = 0;
  const kept = [];
  for (const f of found.sort((a, b) => a.rel.localeCompare(b.rel))) {
    if (total + f.size > MAX_TOTAL_BYTES) {
      notes.push(`${f.rel} (${f.size} bytes) is not reset: the databases pass 2 GiB`);
      continue;
    }
    total += f.size;
    kept.push(f.rel);
  }
  return { files: kept, notes };
}

/** Copy one database with SQLite's online backup (consistent while another connection holds it). */
async function copyDatabase(from, to) {
  const { DatabaseSync, backup } = require("node:sqlite");
  const src = new DatabaseSync(from, { readOnly: true });
  try {
    await backup(src, to);
  } finally {
    src.close();
  }
}

/**
 * The state after the setup command: each database copied into `dir`, with a manifest. Returns
 * the manifest ({ files: [{ path, copy }], notes }).
 */
async function snapshot(repo, dir) {
  fs.mkdirSync(path.join(dir, "base"), { recursive: true });
  const { files, notes } = findDatabases(repo);
  const out = [];
  for (const [i, rel] of files.entries()) {
    const copy = path.join(dir, "base", `${i}.sqlite`);
    try {
      fs.rmSync(copy, { force: true });
      await copyDatabase(path.join(repo, rel), copy);
      out.push({ path: rel, copy });
    } catch (e) {
      notes.push(`${rel} could not be copied: ${String((e && e.message) || e).slice(0, 200)}`);
    }
  }
  const manifest = { files: out, notes };
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(manifest));
  return manifest;
}

function readManifest(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8"));
    return m && Array.isArray(m.files) ? m : null;
  } catch {
    return null;
  }
}

/** Copy each database's `from` copy over the live file. Returns the problems (empty when none). */
async function restoreFrom(repo, files, pick) {
  const problems = [];
  for (const f of files) {
    try {
      await copyDatabase(pick(f), path.join(repo, f.path));
    } catch (e) {
      problems.push(`${f.path}: ${String((e && e.message) || e).slice(0, 200)}`);
    }
  }
  return problems;
}

/** Put the snapshot's databases back (before a test process starts). */
async function restore(repo, dir) {
  const m = readManifest(dir);
  if (!m) return [];
  return restoreFrom(repo, m.files, (f) => f.copy);
}

/**
 * In a Playwright worker, at the start of each authored script (its first hook or test): the
 * first script of an invocation starts from the state the runner restored plus what dependency
 * projects wrote, which is copied as the invocation's start; each later script gets that copy
 * back. `run` is the invocation's own directory (EVIDENCE_STATE_RUN); which script was last is
 * kept there, so a worker restarted after a failure does not reset in the middle of a script.
 */
async function resetForScript(repo, dir, run, file) {
  const m = readManifest(dir);
  if (!m || m.files.length === 0 || !run) return null;
  fs.mkdirSync(run, { recursive: true });
  const lastFile = path.join(run, "last-script");
  let last = "";
  try {
    last = fs.readFileSync(lastFile, "utf8");
  } catch {}
  if (last === file) return null;
  fs.writeFileSync(lastFile, file);
  const start = path.join(run, "start.json");
  if (!fs.existsSync(start)) {
    const copies = [];
    for (const [i, f] of m.files.entries()) {
      const copy = path.join(run, `${i}.sqlite`);
      try {
        fs.rmSync(copy, { force: true });
        await copyDatabase(path.join(repo, f.path), copy);
        copies.push({ path: f.path, copy });
      } catch {}
    }
    fs.writeFileSync(start, JSON.stringify(copies));
    return { restored: false };
  }
  const copies = JSON.parse(fs.readFileSync(start, "utf8"));
  return { restored: true, problems: await restoreFrom(repo, copies, (f) => f.copy) };
}

module.exports = { findDatabases, snapshot, restore, resetForScript, readManifest };

if (require.main === module) {
  const [cmd, repo, dir] = process.argv.slice(2);
  const done = (v) => process.stdout.write(JSON.stringify(v) + "\n");
  (cmd === "snapshot"
    ? snapshot(repo, dir)
    : cmd === "restore"
      ? restore(repo, dir).then((problems) => ({ problems }))
      : Promise.reject(new Error(`unknown command ${cmd}`))
  ).then(done, (e) => {
    done({ error: String((e && e.message) || e).slice(0, 300) });
    process.exitCode = 1;
  });
}
