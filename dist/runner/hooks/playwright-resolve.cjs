// A module resolve hook for Playwright releases before 1.49 (runner/src/playwright-browsers.ts,
// needsImportRewrite), preloaded into every Playwright process with NODE_OPTIONS. They have no
// `tsconfig` config option, so the tsconfig `paths` entry that points `@playwright/test` at the shim,
// and `gitapprove-evidence/stubs` and `/setup` at their helpers, does not apply; and from 1.42 their
// own loader leaves TypeScript files to Node's type stripping on Node 26, so no compiler step of
// theirs can rewrite them either. This hook (node:module registerHooks, which covers require and
// import alike) resolves those names to the files the runner lists in EVIDENCE_PW_IMPORTS, exactly as
// the `paths` entry would, for importers inside the checkout (EVIDENCE_PW_IMPORTS_SCOPE) and outside
// node_modules and the runner's own .evidence folder (EVIDENCE_PW_IMPORTS_OWN), whose shim imports
// the real package. On a Node without registerHooks it does nothing.
"use strict";

const mod = require("node:module");
const { sep } = require("node:path");
const { fileURLToPath } = require("node:url");

let map = {};
try {
  map = JSON.parse(process.env.EVIDENCE_PW_IMPORTS || "{}") || {};
} catch {
  map = {};
}
const scope = process.env.EVIDENCE_PW_IMPORTS_SCOPE || "";
const own = process.env.EVIDENCE_PW_IMPORTS_OWN || "";

if (typeof mod.registerHooks === "function" && scope && Object.keys(map).length) {
  mod.registerHooks({
    resolve(specifier, context, nextResolve) {
      const to = Object.prototype.hasOwnProperty.call(map, specifier) ? map[specifier] : null;
      const parentURL = context && context.parentURL;
      if (
        typeof to === "string" &&
        typeof parentURL === "string" &&
        parentURL.startsWith("file:")
      ) {
        let parent = "";
        try {
          parent = fileURLToPath(parentURL);
        } catch {
          parent = "";
        }
        if (
          parent.startsWith(scope) &&
          !(own && parent.startsWith(own)) &&
          !parent.includes(`${sep}node_modules${sep}`)
        )
          return nextResolve(to, context);
      }
      return nextResolve(specifier, context);
    },
  });
}
