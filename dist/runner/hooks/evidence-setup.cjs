// The state-setup helper for capture scripts (docs/matryoshka-evidence-plan.md, section 7.8,
// "Setting up state"):
//
//   import { sql, tables, databases } from "gitapprove-evidence/setup";
//   console.log(tables());                       // the app's SQLite tables and their columns
//   const [org] = sql("SELECT id FROM orgs WHERE slug = ?", ["acme"]);
//   sql("INSERT INTO members (id, org_id, role) VALUES (?, ?, 'member')", ["m1", org.id]);
//
// A script sets up the state its items need before it captures. The first choices are the app's
// own API (as a seeded user) and the repository's own seed or fixture functions; this helper is
// for the records no endpoint or helper writes (members past a limit, history rows, usage), in
// the SQLite databases the app keeps in its checkout. Every script starts from the state after the
// setup command (hooks/state-snapshot.cjs restores it), so these writes reach no other script.
//
// It opens the database with Node's own SQLite (node:sqlite), so it needs no dependency of the
// repository, and waits for a lock the app server holds. Each call writes one line to the script's
// output (the run's test_output log) saying what it did. It opens no connection outside the file.
//
// The runner resolves the module name to this file (node-http.cjs's resolve hook, and a tsconfig
// `paths` entry for Playwright), and puts hooks/state-snapshot.cjs beside it.
"use strict";
const fs = require("node:fs");
const path = require("node:path");

function snapshotModule() {
  const candidates = [
    process.env.EVIDENCE_STATE_HOOK,
    path.join(__dirname, "state-snapshot.cjs"),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return require(c);
    } catch {}
  }
  return null;
}

/** The repository's directory: where the app and its databases are (the test's working directory). */
function repoDir() {
  return process.cwd();
}

/**
 * The SQLite databases of the app, relative to the repository: the ones the runner resets between
 * scripts (its snapshot's manifest), else those found in the checkout as the runner finds them.
 */
function databases() {
  const dir = process.env.EVIDENCE_STATE_DIR;
  if (dir) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
      if (m && Array.isArray(m.files) && m.files.length) return m.files.map((f) => f.path);
    } catch {}
  }
  const snap = snapshotModule();
  return snap ? snap.findDatabases(repoDir()).files : [];
}

function pick(db) {
  const all = databases();
  if (db) {
    const want = String(db);
    const found = all.find((p) => p === want || path.basename(p) === want);
    if (found) return found;
    if (fs.existsSync(path.resolve(repoDir(), want))) return want;
    throw new Error(
      `gitapprove-evidence/setup: no database ${want}; the app's databases: ${all.join(", ") || "none found"}`,
    );
  }
  if (all.length === 0)
    throw new Error(
      "gitapprove-evidence/setup: no SQLite database in the checkout (the app keeps its data elsewhere: use its API, its seed or fixture functions, or its own database client)",
    );
  if (all.length > 1)
    throw new Error(
      `gitapprove-evidence/setup: several databases (${all.join(", ")}): name one with { db }`,
    );
  return all[0];
}

function open(db) {
  const { DatabaseSync } = require("node:sqlite");
  const rel = pick(db);
  const conn = new DatabaseSync(path.resolve(repoDir(), rel));
  // The app server may hold the database: wait for its lock instead of failing.
  conn.exec("PRAGMA busy_timeout = 10000");
  return { conn, rel };
}

function say(line) {
  try {
    process.stdout.write(`[gitapprove-evidence/setup] ${line}\n`);
  } catch {}
}

const READS = /^\s*(select|pragma|with|explain|values)\b/i;

/**
 * Run one SQL statement on the app's database: the rows for a query (SELECT, PRAGMA, WITH, or a
 * statement with RETURNING), else { changes, lastInsertRowid }. `params` binds ? placeholders (an
 * array) or named ones (an object). `opts.db` names the database when the app has several.
 */
function sql(query, params, opts) {
  const { conn, rel } = open(opts && opts.db);
  try {
    const stmt = conn.prepare(String(query));
    const args = params === undefined ? [] : Array.isArray(params) ? params : [params];
    const text = String(query).replace(/\s+/g, " ").trim();
    if (READS.test(text) || /\breturning\b/i.test(text)) {
      const rows = stmt.all(...args);
      say(`${rel}: ${text.slice(0, 160)} -> ${rows.length} row(s)`);
      return rows;
    }
    const r = stmt.run(...args);
    say(`${rel}: ${text.slice(0, 160)} -> ${r.changes} change(s)`);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  } finally {
    conn.close();
  }
}

/** Run several statements at once (no parameters), in one transaction. */
function sqlScript(script, opts) {
  const { conn, rel } = open(opts && opts.db);
  try {
    conn.exec("BEGIN");
    try {
      conn.exec(String(script));
      conn.exec("COMMIT");
    } catch (e) {
      conn.exec("ROLLBACK");
      throw e;
    }
    say(
      `${rel}: ran a script of ${
        String(script)
          .split(";")
          .filter((s) => s.trim()).length
      } statement(s)`,
    );
  } finally {
    conn.close();
  }
}

/**
 * The database's tables, each with its columns (name, type, not null, default, primary key) and
 * row count: what to read before writing rows. `opts.table` limits it to one table.
 */
function tables(opts) {
  const { conn, rel } = open(opts && opts.db);
  try {
    const names = conn
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((r) => String(r.name))
      .filter((n) => !opts || !opts.table || n === opts.table);
    const out = names.map((name) => {
      const q = `"${name.replace(/"/g, '""')}"`;
      const columns = conn
        .prepare(`PRAGMA table_info(${q})`)
        .all()
        .map((c) => ({
          name: String(c.name),
          type: String(c.type || ""),
          notNull: !!c.notnull,
          default:
            c.dflt_value === null || c.dflt_value === undefined ? null : String(c.dflt_value),
          primaryKey: !!c.pk,
        }));
      let rows = null;
      try {
        rows = Number(conn.prepare(`SELECT count(*) AS n FROM ${q}`).get().n);
      } catch {}
      return { name, columns, rows };
    });
    say(`${rel}: ${out.length} table(s)`);
    return out;
  } finally {
    conn.close();
  }
}

/** tables() as text, one line a table: "users (12 rows): id TEXT pk, email TEXT not null, ...". */
function describeTables(opts) {
  return tables(opts)
    .map(
      (t) =>
        `${t.name}${t.rows === null ? "" : ` (${t.rows} rows)`}: ${t.columns
          .map(
            (c) =>
              `${c.name} ${c.type}${c.primaryKey ? " pk" : ""}${c.notNull ? " not null" : ""}${c.default !== null ? ` default ${c.default}` : ""}`,
          )
          .join(", ")}`,
    )
    .join("\n");
}

module.exports = { sql, sqlScript, tables, describeTables, databases };
