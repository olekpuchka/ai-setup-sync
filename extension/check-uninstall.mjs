// Runs the bundled vscode:uninstall hook the way VS Code does — plain Node, no vscode API —
// against a throwaway HOME, and fails unless every cleanup step did its job. The bundle step
// already rejects a `vscode` import; this also catches code that only fails at runtime outside
// the extension host. The hook swallows its own errors, so each step is checked by its effect.

import { execFileSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

// The block format synced workspaces have on disk (src/gitignore.ts).
const BLOCK = [
  "# >>> AI Setup Sync (managed) >>>",
  "# Setup files synced by the AI Setup Sync extension.",
  "/CLAUDE.md",
  "/.claude/agents/reviewer.md",
  "# <<< AI Setup Sync (managed) <<<",
].join("\n");
const USER_RULE = "*.log";
const USER_INCLUDE = ".env.local";

const root = mkdtempSync(join(tmpdir(), "ai-setup-sync-check-"));
try {
  const workspace = join(root, "workspace");
  const registryDir = join(root, ".ai-setup-sync");
  const at = (rel) => join(workspace, ...rel.split("/"));
  const write = (path, content) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };

  const files = {};
  for (const rel of ["CLAUDE.md", ".claude/agents/reviewer.md"]) {
    const content = Buffer.from(`synced ${rel}\n`);
    write(at(rel), content);
    files[rel] = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
  }
  // Edited after syncing, so its content no longer matches the recorded SHA: must be kept.
  write(at("AGENTS.md"), "edited by the user\n");
  files["AGENTS.md"] = "0".repeat(40);
  write(at(".git/info/exclude"), `${USER_RULE}\n\n${BLOCK}\n`);
  write(at(".worktreeinclude"), `${USER_INCLUDE}\n\n${BLOCK}\n`);
  write(join(registryDir, "managed.json"), JSON.stringify({ workspaces: { [workspace]: { files } } }));

  execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "dist", "uninstall.js")], {
    env: { ...process.env, HOME: root, USERPROFILE: root },
    stdio: "inherit",
    // VS Code gives the real hook about 5s; a slower or hanging hook must fail here, not stall the release.
    timeout: 5000,
  });

  const read = (rel) => (existsSync(at(rel)) ? readFileSync(at(rel), "utf8") : "");
  const failures = [];
  for (const rel of ["CLAUDE.md", ".claude"]) {
    if (existsSync(at(rel))) failures.push(`${rel} still present`);
  }
  if (!existsSync(at("AGENTS.md"))) failures.push("AGENTS.md was deleted despite local edits");
  for (const [rel, own] of [[".git/info/exclude", USER_RULE], [".worktreeinclude", USER_INCLUDE]]) {
    const content = read(rel);
    if (content.includes("AI Setup Sync")) failures.push(`${rel} still has the managed block`);
    if (!content.includes(own)) failures.push(`${rel} lost the user's own entries`);
  }
  if (existsSync(registryDir)) failures.push("registry still present");
  if (failures.length > 0) {
    // exitCode, not exit(): exit() would skip the finally that removes the temp dir.
    console.error(`check:uninstall failed: ${failures.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("check:uninstall passed");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
