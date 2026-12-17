// Launches StashBase in a clean, isolated profile so installation, first sign-in,
// on-demand speech model download, and default settings can be tested without
// touching the developer's real $HOME, Agent logins, or local models.
//
// Usage:
//   pnpm dev:fresh              Wipe test/dev-fresh and launch a brand-new profile
//   pnpm dev:fresh -- --keep    Relaunch the same isolated profile (tests login/window reuse)
//   pnpm dev:fresh -- --no-build Skip rebuilding dist/renderer and dist/electron
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import electronPath from "electron";

import { runForwardedChild } from "./electron/dev.mjs";
import { isolatedEnvironment } from "./testing/environment.ts";

const rawArgs = process.argv.slice(2);
const { values } = parseArgs({
  args: rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs,
  options: {
    keep: { type: "boolean", default: false },
    "no-build": { type: "boolean", default: false },
  },
});

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const profile = path.join(root, "test", "dev-fresh");
const workspace = path.join(profile, "workspace");
const fixtureRoot = path.join(root, "scripts", "fixtures", "manual-test");
const fixtureTemplate = path.join(fixtureRoot, "template");

async function reserveFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  if (!port) throw new Error("Could not reserve a free loopback port.");
  return port;
}

const requiredBuildOutputs = [
  path.join(root, "dist", "renderer", "index.html"),
  path.join(root, "dist", "electron", "renderer", "preload.cjs"),
];
const needsBuild = !values["no-build"] || requiredBuildOutputs.some((file) => !fs.existsSync(file));
if (needsBuild) {
  for (const script of ["build:web", "build:electron-boundary"]) {
    const result = spawnSync("pnpm", [script], {
      cwd: root,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (result.error || result.status !== 0) {
      throw new Error(`pnpm ${script} failed; fresh dev launch aborted.`);
    }
  }
}

if (!values.keep && fs.existsSync(profile)) {
  fs.rmSync(profile, { recursive: true, force: true });
}
for (const sub of ["home", "data", "config"]) {
  fs.mkdirSync(path.join(profile, sub), { recursive: true });
}
if (!fs.existsSync(workspace) && fs.existsSync(fixtureTemplate)) {
  fs.cpSync(fixtureTemplate, workspace, { recursive: true });
  for (const doc of ["PLAYBOOK.md", "PLAYBOOK.zh.md", "SCENARIOS.md", "SCENARIOS.zh.md"]) {
    const src = path.join(fixtureRoot, doc);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(workspace, doc));
  }
}

const port = await reserveFreePort();
const env = isolatedEnvironment(profile);
delete env.ELECTRON_RUN_AS_NODE;
delete env.STASHBASE_DEV_VITE;
env.STASHBASE_APP_ROOT = root;
env.STASHBASE_FOLDER_HOME = workspace;

console.log(`\n[dev:fresh] Isolated profile: ${profile}`);
console.log(`[dev:fresh] Mode: ${values.keep ? "keep existing state (tests relaunch, login reuse, and session/window restore)" : "clean factory reset (fresh account/Agent state, empty Recent list, speech model absent)"}`);
console.log(`[dev:fresh] Ready test fixtures: ${workspace}`);
console.log(`[dev:fresh] Projects: project-a (Maple Studio), project-b (Cedar Labs), plus drop-files/`);
console.log(`[dev:fresh] Tip: open project-a / project-b from Welcome, or run: open "${workspace}"`);
console.log(`[dev:fresh] Relaunch without wiping: pnpm dev:fresh -- --keep\n`);

await runForwardedChild(
  electronPath,
  [".", `--port=${port}`, `--user-data-dir=${path.join(profile, "config", "desktop")}`],
  env,
);
