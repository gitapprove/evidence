// A Playwright reporter the runner adds next to its JSON reporter (runner/src/run.ts): it keeps what
// the run's app server printed, for the authoring agent's app_server log (lib/evidence/agent-logs.ts).
// Playwright reports a webServer's stdout and stderr (the wrapper config pipes both) as output that
// belongs to no test, and a failure to start it as a global error. Output of a test (the script's
// own console) is in the test command's output already. It also notes when the first test began
// (`raw/pw-first-test.txt`, epoch milliseconds): the time before it is Playwright's start-up and the
// app server's start, which the authoring agent's time budget does not count on an instance's first
// Playwright run. It never throws into the run.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DIR = process.env.EVIDENCE_ARTIFACT_DIR;
const RAW = DIR ? join(DIR, "raw") : null;
// lib/evidence/agent-logs.ts RAW_LOG_MAX_BYTES, mirrored (the reporter imports nothing of
// GitApprove's): a real-resource bound on the instance's disk. Past it the rest is not written, and
// a last line says so.
const MAX_BYTES = 512 * 1024 * 1024;
let written = 0;
let over = false;
let firstTest = false;

function write(text) {
  if (!RAW || process.env.EVIDENCE_PERF_RUN) return;
  try {
    const s = typeof text === "string" ? text : Buffer.from(text).toString("utf8");
    const n = Buffer.byteLength(s);
    if (written + n > MAX_BYTES) {
      if (!over) {
        over = true;
        mkdirSync(RAW, { recursive: true });
        appendFileSync(
          join(RAW, "app-server.log"),
          `\n[the runner kept the first ${written} bytes of the app server's output (its limit is ${MAX_BYTES}); the rest was not written]\n`,
        );
      }
      return;
    }
    written += n;
    mkdirSync(RAW, { recursive: true });
    appendFileSync(join(RAW, "app-server.log"), s);
  } catch {
    // a log that cannot be written is not worth failing the run for
  }
}

export default class EvidenceLogReporter {
  printsToStdio() {
    return false;
  }
  onTestBegin() {
    if (firstTest || !RAW || process.env.EVIDENCE_PERF_RUN) return;
    firstTest = true;
    try {
      mkdirSync(RAW, { recursive: true });
      writeFileSync(join(RAW, "pw-first-test.txt"), String(Date.now()));
    } catch {
      // without it, the start-up counts against the agent's time
    }
  }
  onStdOut(chunk, test) {
    if (!test) write(chunk);
  }
  onStdErr(chunk, test) {
    if (!test) write(chunk);
  }
  onError(error) {
    write(`[Playwright] ${String(error?.message ?? error)}\n`);
  }
}
