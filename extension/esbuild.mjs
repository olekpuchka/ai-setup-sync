// Bundles the extension and the uninstall hook into one file each. esbuild strips types without
// checking them, so type-checking runs separately: `npm run lint`, or alongside `--watch`.
//
//   node esbuild.mjs               development build, with source maps
//   node esbuild.mjs --production  what the VSIX ships: a clean dist/, no source maps
//   node esbuild.mjs --watch       rebuild on save, with tsc reporting type errors

import { execFileSync, spawn } from "child_process";
import * as esbuild from "esbuild";
import { rmSync } from "fs";
import { createRequire } from "module";
import { constants } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const common = {
  // Paths below resolve against this file, not wherever the script is run from.
  absWorkingDir: here,
  bundle: true,
  platform: "node",
  format: "cjs",
  // Tracks the extension-host runtime, like tsconfig's target.
  target: "es2024",
  // Not minified: at this size it saves little, and readable output keeps stack traces in
  // user bug reports pointing at real code (the VSIX ships no source maps).
  sourcemap: !production,
  logLevel: "info",
};

const builds = [
  { ...common, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", external: ["vscode"] },
  // No `vscode` external: the uninstall hook runs in plain Node, so a vscode import anywhere
  // in its module graph fails the build (type-only imports are erased and harmless).
  // check-uninstall.mjs then runs the result to catch failures that only show at runtime.
  { ...common, entryPoints: ["src/uninstall.ts"], outfile: "dist/uninstall.js" },
];

if (production) {
  // Only here: a dev build can run while a dev host has dist/ loaded, and esbuild overwrites
  // its outputs anyway. The shipped build starts clean so no leftover source map is packaged.
  rmSync(join(here, "dist"), { recursive: true, force: true });
}

if (watch) {
  // Via the package's own bin entry: TypeScript's `exports` doesn't expose bin/tsc, and npm may
  // hoist the package elsewhere.
  const require = createRequire(import.meta.url);
  const tsPackage = require.resolve("typescript/package.json");
  const tscBin = join(dirname(tsPackage), require(tsPackage).bin.tsc);
  // bin/tsc is a Node wrapper that may start the native compiler as its own child (always on
  // Windows), so stopping tsc means stopping that whole tree. On POSIX it gets its own process
  // group, which also keeps a terminal Ctrl+C from reaching it before this script decides.
  const windows = process.platform === "win32";
  const tsc = spawn(process.execPath, [tscBin, "-p", here, "--watch", "--preserveWatchOutput"], {
    stdio: "inherit",
    detached: !windows,
  });
  let stopping = false;
  tsc.on("error", (err) => console.error(`Type-checking not running: ${err.message}`));
  tsc.on("exit", (code) => {
    if (!stopping) console.error(`Type-checking stopped (tsc exited with ${code}); bundling continues.`);
  });
  // Tied to this process, so a failed or stopped build never leaves tsc watching on its own.
  // Signals too: they end the process without running "exit" (e.g. VS Code stopping a task).
  process.on("exit", () => {
    stopping = true;
    try {
      if (windows) execFileSync("taskkill", ["/pid", String(tsc.pid), "/T", "/F"], { stdio: "ignore" });
      else process.kill(-tsc.pid);
    } catch {
      /* already gone */
    }
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => process.exit(128 + constants.signals[signal]));
  }
  await Promise.all(builds.map(async (options) => (await esbuild.context(options)).watch()));
} else {
  await Promise.all(builds.map((options) => esbuild.build(options)));
}
