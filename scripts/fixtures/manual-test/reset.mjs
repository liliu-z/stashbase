// Prepares a clean copy of the Noor manual-test sample workspace.
//
// Usage:
//   node scripts/fixtures/manual-test/reset.mjs [target-directory]
//
// Without a target, resets test/manual-test-run under the repository root.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../..");
const defaultDir = path.join(repoRoot, "test", "manual-test-run");
const targetDir = path.resolve(process.argv[2] ?? defaultDir);
const sentinel = ".stashbase-manual-test-workspace";

if (fs.existsSync(targetDir)) {
  if (!fs.statSync(targetDir).isDirectory()) {
    console.error(`Refusing to overwrite non-directory path: ${targetDir}`);
    process.exit(1);
  }
  // Refuse to wipe any non-empty directory that was not created by this script.
  const entries = fs.readdirSync(targetDir);
  if (entries.length > 0 && !fs.existsSync(path.join(targetDir, sentinel))) {
    console.error(`Refusing to reset non-empty directory without ${sentinel}: ${targetDir}`);
    console.error(`Pass an empty directory, a previous manual-test-run directory, or omit the path to use ${defaultDir}.`);
    process.exit(1);
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
}

fs.mkdirSync(targetDir, { recursive: true });
fs.cpSync(path.join(scriptDir, "template"), targetDir, { recursive: true });
for (const guide of ["PLAYBOOK", "SCENARIOS"]) {
  fs.copyFileSync(path.join(scriptDir, `${guide}.md`), path.join(targetDir, `${guide}.md`));
}
fs.writeFileSync(path.join(targetDir, sentinel), "stashbase-manual-test-workspace\n");

console.log(`Prepared clean manual test workspace at: ${targetDir}`);
console.log("Note: reset.mjs resets fixture files only (reuses your existing dev logins and registered projects).");
console.log("For a clean factory profile (fresh Onboarding / empty Recent list), run: pnpm dev:fresh");
