// Install phase: downloads and unpacks one Gradle distribution (runner/src/lang/jvm.ts
// has already checked that the URL is the official one). Usage:
//   node fetch-gradle.mjs <version> <url> <sha256|-> <destRoot>
// Prints the path of the `gradle` launcher on stdout, or nothing on failure (the
// caller then uses the image's gradle). Diagnostics go to stderr.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [version, url, sha, dest] = process.argv.slice(2);
const bin = join(dest, `gradle-${version}`, "bin", "gradle");
try {
  if (!existsSync(bin)) {
    mkdirSync(dest, { recursive: true });
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (sha && sha !== "-") {
      const got = createHash("sha256").update(buf).digest("hex");
      if (got !== sha.toLowerCase()) throw new Error(`checksum mismatch: ${got}`);
    }
    const zip = join(dest, `gradle-${version}.zip`);
    writeFileSync(zip, buf);
    const tries = [
      ["unzip", ["-q", "-o", zip, "-d", dest]],
      ["jar", ["xf", zip]],
      ["python3", ["-m", "zipfile", "-e", zip, dest]],
    ];
    let ok = false;
    for (const [cmd, args] of tries) {
      const r = spawnSync(cmd, args, { cwd: dest, stdio: "ignore" });
      if (r.status === 0 && existsSync(bin)) {
        ok = true;
        break;
      }
    }
    rmSync(zip, { force: true });
    if (!ok) throw new Error("could not unpack the distribution");
    spawnSync("chmod", ["+x", bin]);
  }
  process.stdout.write(bin + "\n");
} catch (e) {
  console.error(`jvm: gradle ${version}: ${e.message}`);
}
