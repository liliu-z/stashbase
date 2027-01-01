import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { registerProjectFolderAsync, removeRecentAsync } from "../folder.ts";
import { writeProjectFile } from "../project-file-mutations.ts";
import { createProjectOperations } from "../project-operations/index.ts";
import { withAgentProjectScope } from "../project-request-scope.ts";
import { withProjectPathLock } from "../project-path-lock.ts";
import { setHostedAccountSession, syncAccountEpoch } from "../app-config.ts";
import { notifyCloudAccountChanged, onCloudAccountChanged } from "../cloud-upload/account-events.ts";
import {
  beginLocalSyncChange,
  holdLocalSyncDiscovery,
  subscribeLocalSync,
  wakeLocalSync,
} from "./events.ts";
import { LocalSyncCoordinator, openExistingLocalSync } from "./coordinator.ts";
import { MAX_SYNC_FILE_BYTES, pathDisposition } from "./policy.ts";
import { readStableSnapshot } from "./discovery.ts";
import { contentDigest, LocalSyncStore, type Binding } from "./store.ts";

const bytes = (value: string) => Buffer.from(value);
function workspace(t: TestContext) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-local-sync-"));
  const root = path.join(temp, "project");
  const data = path.join(temp, "app-data", "file-sync");
  fs.mkdirSync(root, { recursive: true });
  const releases: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    for (const release of releases.reverse()) await release();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  return {
    temp,
    root,
    data,
    cleanup: (release: () => void | Promise<void>) => releases.push(release),
  };
}
function reserve(
  store: LocalSyncStore,
  root: string,
  account = "account-a",
  project = "project-a",
) {
  return store.reserve({ root, account, project, device: "synthetic-device" });
}
function owner(store: LocalSyncStore, root: string, extra: string[] = [], now = Date.now) {
  return new LocalSyncCoordinator(store, {
    subject: "account-a",
    configuredRoots: () => [root, ...extra],
    automatic: false,
    now,
  });
}
async function reconcile(coordinator: LocalSyncCoordinator, scope: Binding) {
  for (let i = 0; i < 200; i++) if (await coordinator.scanSlice(scope)) return;
  assert.fail("Local Sync scan did not finish within its budget");
}
function savedBytes(store: LocalSyncStore, scope: Binding, digest: string | null) {
  assert.ok(digest);
  return Buffer.from(store.snapshot(scope, digest)!).toString("utf8");
}
function child(script: string, args: string[]) {
  return new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    output: string;
  }>((resolve, reject) => {
    const processChild = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script, ...args],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    processChild.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    processChild.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    processChild.on("error", reject);
    processChild.on("close", (code, signal) => resolve({ code, signal, output }));
  });
}

// The database is reopened across independent owners and real child processes.
test("installation registry reserves equal, nested and aliased roots across accounts and windows", async (t) => {
  const { temp, root, data, cleanup } = workspace(t);
  const nested = path.join(root, "nested");
  fs.mkdirSync(nested);
  const alias = path.join(temp, "alias");
  fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  const a = new LocalSyncStore(data);
  const b = new LocalSyncStore(data);
  cleanup(() => {
    a.close();
    b.close();
  });
  const first = reserve(a, root);
  const sensitive = path.join(temp, ".ssh");
  fs.mkdirSync(sensitive);
  const sensitiveAlias = path.join(temp, "credentials-alias");
  fs.symlinkSync(sensitive, sensitiveAlias, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => reserve(b, sensitiveAlias, "account-b", "project-b"), /reviewed linking/);
  for (const candidate of [root, nested, temp, alias, path.join(alias, "nested")]) {
    assert.throws(
      () => reserve(b, candidate, "account-b", "project-b"),
      /already reserved|outside the project/,
    );
  }
  a.pause(first);
  assert.throws(() => reserve(b, alias, "account-b", "project-b"), /already reserved/);
  fs.renameSync(root, path.join(temp, "unmounted"));
  fs.mkdirSync(root);
  assert.throws(() => reserve(b, root, "account-b", "project-b"), /already reserved/);
  assert.throws(() => a.resume(a.bindings()[0]!, "account-a"), /reviewed linking/);
  assert.equal(a.bindings().length, 1);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("two processes racing overlapping reservations have exactly one winner", async (t) => {
  const { root, data, cleanup } = workspace(t);
  const nested = path.join(root, "nested");
  fs.mkdirSync(nested);
  new LocalSyncStore(data).close();
  const script = `import {LocalSyncStore} from './server/file-sync/store.ts';
    const [data,root,account]=process.argv.slice(1);const s=new LocalSyncStore(data);
    try{s.reserve({root,account,project:account,device:'test'});console.log('reserved')}catch(e){console.log(e.message);process.exitCode=1}finally{s.close()}`;
  const results = await Promise.all([
    child(script, [data, root, "a"]),
    child(script, [data, nested, "b"]),
  ]);
  assert.equal(
    results.filter((r) => r.code === 0).length,
    1,
    results.map((r) => r.output).join("\n"),
  );
  const store = new LocalSyncStore(data);
  cleanup(() => store.close());
  assert.equal(store.bindings().length, 1);
  assert.deepEqual(fs.readdirSync(nested), []);
});

test("the disabled startup seam never creates app or project Sync metadata", (t) => {
  const { root, data } = workspace(t);
  assert.equal(
    openExistingLocalSync(data, {
      subject: "account-a",
      configuredRoots: () => [root],
    }),
    undefined,
  );
  beginLocalSyncChange(root)({ kind: "rescan" });
  wakeLocalSync();
  assert.equal(fs.existsSync(data), false);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("wake, focused rescan and periodic scans use one worker and skip tentative import publication", async (t) => {
  const { root, data, cleanup } = workspace(t);
  const store = new LocalSyncStore(data);
  reserve(store, root);
  const coordinator = new LocalSyncCoordinator(store, {
    subject: "account-a",
    configuredRoots: () => [root],
    periodMs: 100,
    automatic: true,
  });
  cleanup(() => coordinator.close());
  const scope = store.bindings()[0]!;
  const wait = async (predicate: () => boolean) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("background reconciliation did not complete");
  };
  await wait(() => store.binding(scope).dirty === 0);
  const release = holdLocalSyncDiscovery(root);
  fs.writeFileSync(path.join(root, "tentative.md"), "rolling back");
  wakeLocalSync();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(!store.entries(scope).some((entry) => entry.path === "tentative.md"));
  fs.unlinkSync(path.join(root, "tentative.md"));
  release();
  fs.writeFileSync(path.join(root, "wake.md"), "wake");
  wakeLocalSync();
  await wait(() => store.entries(scope).some((entry) => entry.path === "wake.md"));
  fs.writeFileSync(path.join(root, "focus.md"), "focus");
  beginLocalSyncChange(root)({ kind: "rescan" });
  await wait(() => store.entries(scope).some((entry) => entry.path === "focus.md"));
  fs.writeFileSync(path.join(root, "periodic.md"), "periodic");
  await wait(() => store.entries(scope).some((entry) => entry.path === "periodic.md"));
});

const epoch = "77777777-7777-4444-9999-111111111111";
function ready(store: LocalSyncStore, scope: Binding, through = "0"): Binding {
  const binding = store.beginBootstrap(scope, epoch, through);
  store.advancePull(binding, epoch, through, through, false);
  store.advancePull(binding, epoch, through, through, false);
  return store.binding(binding);
}
function harness(t: TestContext, budget?: number) {
  const ws = workspace(t);
  const store = new LocalSyncStore(ws.data, budget);
  reserve(store, ws.root);
  const coordinator = owner(store, ws.root);
  ws.cleanup(() => coordinator.close());
  const scope = ready(store, store.bindings()[0]!);
  return {
    ...ws,
    store,
    coordinator,
    scope,
    scan: () => reconcile(coordinator, scope),
  };
}
async function confirmed(
  conn: ReturnType<typeof harness>,
  nativePath = "draft.md",
  contents = "first",
) {
  const { root, store, scope, scan } = conn;
  fs.mkdirSync(path.dirname(path.join(root, nativePath)), { recursive: true });
  fs.writeFileSync(path.join(root, nativePath), contents);
  await scan();
  const mutation = store.mutations(scope).find((row) => row.path === nativePath.normalize("NFC"))!;
  assert.equal(mutation.kind, "upsert");
  const submission = store.stageSubmission(scope, mutation, bytes(contents));
  store.confirmSubmissions(scope, epoch, [
    { id: submission.id, path: mutation.path, version: "1" },
  ]);
  assert.equal(store.binding(scope).lastSeq, "0");
  store.advancePull(scope, epoch, "1", "1", false);
  return mutation;
}

test("local project files and path baselines survive saves, paired moves and deletes independently of network", async (t) => {
  const { root, store, scope, scan } = harness(t);
  await registerProjectFolderAsync(root);
  const original = path.join(root, "draft.md");
  await writeProjectFile(original, "saved offline");
  await scan();
  assert.equal(store.entries(scope).length, 1);
  const mutation = store.mutations(scope)[0]!;
  assert.equal(mutation.kind, "upsert");
  const pending = store.stageSubmission(scope, mutation, bytes("saved offline"));
  await writeProjectFile(original, "newer offline", { overwrite: true });
  await scan();
  assert.equal(savedBytes(store, scope, pending.digest), "saved offline");
  store.confirmSubmissions(scope, epoch, [{ id: pending.id, path: pending.path, version: "1" }]);
  assert.equal(store.binding(scope).lastSeq, "0");
  assert.equal(store.bases(scope)[0]?.digest, contentDigest(bytes("saved offline")));
  const successor = store.mutations(scope)[0]!;
  assert.equal(successor.expectedVersion, "1");
  assert.equal(successor.kind, "upsert");
  if (successor.kind === "upsert")
    assert.equal(successor.digest, contentDigest(bytes("newer offline")));
  store.advancePull(scope, epoch, "1", "1", false);
  const second = store.stageSubmission(scope, successor, bytes("newer offline"));
  store.confirmSubmissions(scope, epoch, [{ id: second.id, path: second.path, version: "2" }]);
  store.advancePull(scope, epoch, "2", "2", false);
  await scan();
  assert.deepEqual(store.mutations(scope), []);
  assert.equal(store.snapshot(scope, second.digest!), undefined);
  const renamed = path.join(root, "renamed.md");
  fs.renameSync(original, renamed);
  await scan();
  const pair = store.mutations(scope);
  assert.deepEqual(
    pair.map(({ kind, path }) => [kind, path]),
    [
      ["upsert", "renamed.md"],
      ["delete", "draft.md"],
    ],
  );
  const destination = store.stageSubmission(scope, pair[0]!, bytes("newer offline"));
  const source = store.stageSubmission(scope, pair[1]!);
  store.confirmSubmissions(scope, epoch, [
    { id: destination.id, path: destination.path, version: "3" },
    { id: source.id, path: source.path, version: "3" },
  ]);
  assert.equal(store.bases(scope).find((row) => row.path === "draft.md")?.digest, null);
  store.advancePull(scope, epoch, "3", "3", false);
  await scan();
  assert.deepEqual(store.mutations(scope), []);
  fs.unlinkSync(renamed);
  await scan();
  assert.deepEqual(
    store.mutations(scope).map(({ kind, path, expectedVersion }) => ({
      kind,
      path,
      expectedVersion,
    })),
    [{ kind: "delete", path: "renamed.md", expectedVersion: "3" }],
  );
  assert.equal(
    store.entries(scope).some((row) => row.path === ""),
    false,
  );
});

test("only files within the exact byte limit are inventoried, including instructions and empty files", async (t) => {
  const { root, store, scope, scan, temp } = harness(t);
  for (const file of ["AGENTS.md", "CLAUDE.md", "empty.md"])
    fs.writeFileSync(path.join(root, file), "");
  fs.mkdirSync(path.join(root, "empty-folder"));
  fs.writeFileSync(path.join(root, "exact.bin"), Buffer.alloc(MAX_SYNC_FILE_BYTES, 65));
  fs.writeFileSync(path.join(root, "oversized.bin"), "x");
  fs.truncateSync(path.join(root, "oversized.bin"), MAX_SYNC_FILE_BYTES + 1);
  const excluded = [
    "credentials.json",
    "nested/id_rsa",
    "nested/key.PEM",
    ".env",
    "Thumbs.db",
    "node_modules/x.md",
    "out.nosync/x.md",
    "notes.icloud",
    "vendor/x.md",
    "build/x.md",
  ];
  for (const name of excluded) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), "private");
  }
  const outside = path.join(temp, "outside.txt");
  fs.writeFileSync(outside, "outside");
  fs.symlinkSync(outside, path.join(root, "link.md"));
  await scan();
  assert.deepEqual(
    store.entries(scope).map((row) => row.path),
    ["AGENTS.md", "CLAUDE.md", "empty.md", "exact.bin"],
  );
  assert.equal(store.entries(scope).find((row) => row.path === "exact.bin")?.size, 50_000_000);
  assert.equal(
    store.entries(scope).find((row) => row.path === "empty.md")?.digest,
    contentDigest(Buffer.alloc(0)),
  );
  assert.equal(
    store.skips(scope).find((row) => row.nativePath === "oversized.bin")?.reason,
    "oversized",
  );
  assert.equal(store.binding(scope).health, "review");
  const staged = store.mutations(scope).find((row) => row.path === "empty.md")!;
  assert.equal(
    store.stageSubmission(scope, staged, Buffer.alloc(0)).digest,
    contentDigest(Buffer.alloc(0)),
  );
});

test("portable names use the same wire policy as the lightweight API, without truncating native names", () => {
  for (const path of [
    "docs/x:stream",
    "docs/CON",
    "docs/lpt².txt",
    "docs/NUL .txt",
    "docs/name.",
    "docs/name ",
    "docs/a?b",
    "a/".repeat(64) + "b",
    "é".repeat(128),
    Array(11).fill("a".repeat(200)).join("/"),
  ])
    assert.equal(pathDisposition(path), "nonportable", path);
  for (const path of [
    "docs/credentials.json",
    "docs/private.p12",
    "docs/.stashbase/file.md",
    "project.nosync/draft.md",
    "docs/coverage/x.md",
  ])
    assert.equal(pathDisposition(path), "excluded", path);
  assert.equal(pathDisposition("docs/lazy.icloud"), "placeholder");
  assert.equal(pathDisposition("é.md"), "eligible");
  assert.equal(pathDisposition("e\u0301.md"), "eligible");
});

test("a complete scan catches a same-size edit even when mtime was preserved", async (t) => {
  const conn = harness(t);
  const { root, store, scope, scan } = conn;
  await confirmed(conn, "doc.md", "aaa");
  const file = path.join(root, "doc.md"),
    before = fs.statSync(file);
  fs.writeFileSync(file, "bbb");
  fs.utimesSync(file, before.atime, before.mtime);
  await scan();
  assert.equal(store.mutations(scope)[0]?.kind, "upsert");
  assert.equal(store.entries(scope)[0]?.digest, contentDigest(bytes("bbb")));
});

test("returning files and incomplete scans cannot authorize a previously proposed deletion", async (t) => {
  const conn = harness(t);
  const { root, store, scope, scan } = conn;
  await confirmed(conn);
  const file = path.join(root, "draft.md");
  fs.unlinkSync(file);
  await scan();
  const deletion = store.mutations(scope)[0]!;
  assert.equal(deletion.kind, "delete");
  fs.writeFileSync(file, "returned");
  assert.throws(() => store.stageSubmission(scope, deletion), /no longer current/);
  fs.unlinkSync(file);
  await scan();
  assert.equal(store.mutations(scope)[0]?.kind, "delete");
  store.beginInventory(scope);
  assert.deepEqual(store.mutations(scope), []);
  store.finishScan(scope, "incomplete", store.binding(scope).changeCounter, false);
  assert.deepEqual(store.mutations(scope), []);
});

test("never infer delete from a formerly eligible file growing oversized, becoming linked or a directory", async (t) => {
  const conn = harness(t);
  const { root, store, scope, scan } = conn;
  await confirmed(conn);
  const file = path.join(root, "draft.md");
  fs.truncateSync(file, MAX_SYNC_FILE_BYTES + 1);
  await scan();
  assert.equal(store.entries(scope)[0]?.state, "held");
  assert.ok(!store.mutations(scope).some((row) => row.kind === "delete"));
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, "child.md"), "safe");
  await scan();
  assert.ok(!store.mutations(scope).some((row) => row.kind === "delete"));
  fs.rmSync(file, { recursive: true });
  fs.writeFileSync(path.join(root, ".hidden"), "private");
  fs.symlinkSync(path.join(root, ".hidden"), file);
  await scan();
  assert.ok(!store.mutations(scope).some((row) => row.kind === "delete"));
});

test("temporary hard links (such as iCloud staging) defer as special without creating a permanent scope hold", async (t) => {
  const conn = harness(t);
  const { root, temp, data, store, scope, scan } = conn;
  await confirmed(conn, "users.md", "initial");
  const file = path.join(root, "users.md");
  fs.writeFileSync(file, "edited before cloud staging");
  const stagingLink = path.join(temp, "icloud-stage.md");
  fs.linkSync(file, stagingLink);

  // Even a fresh store restart (running `refreshScope` -> `isolate`) while
  // `nlink === 2` must not lock `users.md` into `scope_hold`.
  await scan();
  assert.equal(store.heldPaths(scope).length, 0);
  assert.equal(store.entries(scope).find((row) => row.path === "users.md")?.state, "held");
  assert.equal(store.skips(scope).find((row) => row.nativePath === "users.md")?.reason, "special");
  assert.equal(store.binding(scope).health, "review");
  assert.deepEqual(store.mutations(scope), []);

  await conn.coordinator.close();
  const reopened = new LocalSyncStore(data);
  conn.cleanup(() => reopened.close());
  const reopenedCoordinator = owner(reopened, root);
  conn.cleanup(() => reopenedCoordinator.close());
  const reopenedScope = reopened.bindings()[0]!;
  await reconcile(reopenedCoordinator, reopenedScope);
  assert.equal(reopened.heldPaths(reopenedScope).length, 0);
  assert.equal(reopened.skips(reopenedScope).find((row) => row.nativePath === "users.md")?.reason, "special");
  assert.equal(reopened.binding(reopenedScope).health, "review");

  // Once the transient hard link disappears, the next scan recovers cleanly.
  fs.unlinkSync(stagingLink);
  await reconcile(reopenedCoordinator, reopenedScope);
  assert.equal(reopened.heldPaths(reopenedScope).length, 0);
  assert.equal(reopened.binding(reopenedScope).health, "ready");
  assert.equal(reopened.entries(reopenedScope).find((row) => row.path === "users.md")?.state, "live");
  assert.deepEqual(
    reopened.mutations(reopenedScope).map(({ kind, path: p }) => ({ kind, path: p })),
    [{ kind: "upsert", path: "users.md" }],
  );
});

test("missing, replaced and remounted roots preserve prior state and cannot form delete candidates", async (t) => {
  const conn = harness(t);
  const { root, store, scope, scan, temp } = conn;
  await confirmed(conn);
  fs.renameSync(root, path.join(temp, "offline"));
  await scan();
  assert.equal(store.binding(scope).health, "unavailable");
  assert.deepEqual(store.mutations(scope), []);
  fs.mkdirSync(root);
  await scan();
  assert.deepEqual(store.mutations(scope), []);
  assert.equal(store.bases(scope)[0]?.digest, contentDigest(bytes("first")));
  fs.rmdirSync(root);
  fs.renameSync(path.join(temp, "offline"), root);
  await scan();
  assert.equal(store.binding(scope).health, "ready");
  assert.deepEqual(store.mutations(scope), []);
});

test("cloud account listeners share the persisted fence and dispose independently", (t) => {
  const sync: string[] = [];
  const other: string[] = [];
  t.after(onCloudAccountChanged(() => { throw new Error("unavailable listener"); }));
  const unsubscribe = subscribeLocalSync({
    begin: () => undefined,
    hold: () => undefined,
    accountChanged: (_, epoch) => sync.push(epoch),
    removed: () => {},
    wake: () => {},
  });
  t.after(unsubscribe);
  t.after(onCloudAccountChanged((_, epoch) => other.push(epoch)));
  setHostedAccountSession(undefined);
  const first = syncAccountEpoch();
  unsubscribe();
  setHostedAccountSession(undefined);
  const second = syncAccountEpoch();
  assert.notEqual(first, second);
  assert.deepEqual(sync, [first]);
  assert.deepEqual(other, [first, second]);
});

test("the source lock prevents an in-flight scan from publishing after sign-out", async (t) => {
  const { root, store, scope, coordinator } = harness(t);
  const file = path.join(root, "draft.md");
  fs.writeFileSync(file, "offline");
  let release!: () => void, locked!: () => void;
  const acquired = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const lock = withProjectPathLock([{ path: file, kind: "entry" }], async () => {
    locked();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  await acquired;
  const scan = coordinator.scanSlice(scope);
  await new Promise((resolve) => setTimeout(resolve, 25));
  notifyCloudAccountChanged(undefined, syncAccountEpoch());
  release();
  await lock;
  await scan;
  const paused = store.bindings()[0]!;
  assert.equal(paused.mode, "paused");
  assert.equal(store.entries(paused).length, 0);
  notifyCloudAccountChanged("account-a", syncAccountEpoch());
  const resumed = store.resume(paused, "account-a");
  await reconcile(coordinator, resumed);
  assert.equal(store.entries(resumed)[0]?.digest, contentDigest(bytes("offline")));
});

test("delayed source notifications cannot cross an account or project membership generation", async (t) => {
  const conn = harness(t);
  const { root, store, scope, coordinator, scan } = conn;
  await registerProjectFolderAsync(root);
  const file = path.join(root, "draft.md");
  await writeProjectFile(file, "saved");
  await scan();
  const pending = store.stageSubmission(scope, store.mutations(scope)[0]!, bytes("saved"));
  const delayed = beginLocalSyncChange(root);
  setHostedAccountSession(undefined);
  const paused = store.bindings()[0]!;
  assert.equal(paused.mode, "paused");
  assert.throws(() =>
    store.confirmSubmissions(scope, epoch, [{ id: pending.id, path: pending.path, version: "1" }]),
  );
  delayed({ kind: "saved" });
  notifyCloudAccountChanged("account-b", syncAccountEpoch());
  assert.throws(() => store.resume(paused, "account-b"));
  assert.throws(() => reserve(store, root, "account-b", "other"));
  await writeProjectFile(file, "newer local", { overwrite: true });
  assert.equal(savedBytes(store, paused, pending.digest), "saved");
  notifyCloudAccountChanged("account-a", syncAccountEpoch());
  const resumed = store.resume(store.bindings()[0]!, "account-a");
  await reconcile(coordinator, resumed);
  assert.equal(store.entries(resumed)[0]?.digest, contentDigest(bytes("newer local")));
  await removeRecentAsync(root);
  assert.equal(store.bindings()[0]!.mode, "paused");
  assert.equal(fs.readFileSync(file, "utf8"), "newer local");
  assert.throws(() => reserve(store, root, "account-b", "other"));
});

test("account epoch remains independent of a locked registry, even when the original account returns", async (t) => {
  const { root, data, store, scope } = harness(t);
  await registerProjectFolderAsync(root);
  const blocker = new DatabaseSync(path.join(data, "sync.sqlite"));
  blocker.exec("BEGIN IMMEDIATE");
  try {
    setHostedAccountSession(undefined);
    assert.throws(() => store.dirty(scope), /epoch changed/);
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
  }
  assert.throws(() => store.mutations(scope), /epoch changed/);
  store.restart("account-a");
  assert.equal(store.bindings()[0]?.mode, "paused");
});

test("project removal fence survives a failed registry pause and re-registration", async (t) => {
  const { root, data, store, scope } = harness(t);
  await registerProjectFolderAsync(root);
  const blocker = new DatabaseSync(path.join(data, "sync.sqlite"));
  blocker.exec("BEGIN IMMEDIATE");
  try {
    await removeRecentAsync(root);
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
  }
  await registerProjectFolderAsync(root);
  assert.throws(() => store.dirty(scope), /removal fence|Stale/);
  store.restart("account-a");
  assert.equal(store.bindings()[0]?.mode, "paused");
});

test("nested scope and remembered policy holds survive re-inclusion and preserve submitted bytes", async (t) => {
  const { root, store, scope, coordinator } = harness(t);
  const nested = path.join(root, "nested");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, "draft.md"), "private when held");
  await reconcile(coordinator, scope);
  const pending = store.stageSubmission(
    scope,
    store.mutations(scope)[0]!,
    bytes("private when held"),
  );
  const restricted = store.setPolicy(scope, ["nested"]);
  await reconcile(coordinator, restricted);
  assert.equal(savedBytes(store, restricted, pending.digest), "private when held");
  assert.ok(!store.mutations(restricted).length);
  const unrestricted = store.setPolicy(restricted, []);
  await reconcile(coordinator, unrestricted);
  assert.equal(store.permits(unrestricted, "nested/draft.md"), false);
  assert.equal(savedBytes(store, unrestricted, pending.digest), "private when held");
});

test("registered nested aliases and moved paused roots are still reserved physically", async (t) => {
  const { root, data, temp, cleanup } = workspace(t);
  const nested = path.join(temp, "other");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, "secret.md"), "private");
  const store = new LocalSyncStore(data);
  reserve(store, root);
  const other = reserve(store, nested, "account-b", "project-b");
  store.pause(other);
  const moved = path.join(root, "moved");
  fs.renameSync(nested, moved);
  const worker = owner(store, root);
  cleanup(() => worker.close());
  const active = store.bindings().find((row) => row.account === "account-a")!;
  await reconcile(worker, active);
  assert.deepEqual(store.entries(active), []);
  assert.equal(store.permits(active, "moved/secret.md"), false);
});

test("same normalized wire key with distinct physical files is held, while distinct case files remain separate", async (t) => {
  const { root, store, scope, scan } = harness(t);
  fs.writeFileSync(path.join(root, "Résumé.md"), "upper");
  fs.writeFileSync(path.join(root, "résumé.md"), "lower");
  fs.writeFileSync(path.join(root, "re\u0301sume\u0301.md"), "decomposed");
  const names = fs.readdirSync(root);
  await scan();
  const actual = store.entries(scope);
  assert.deepEqual(actual.map((row) => row.nativePath).sort(), names.sort());
  for (const row of actual) assert.equal(row.path, row.nativePath.normalize("NFC"));
  if (names.length === 3) {
    assert.equal(store.binding(scope).health, "review");
    assert.deepEqual(
      store.mutations(scope).map((row) => row.path),
      ["Résumé.md"],
    );
  } else {
    assert.equal(new Set(store.mutations(scope).map((row) => row.path)).size, names.length);
  }
});

test("case-only rename changes the wire path even when native lookup aliases the old spelling", async (t) => {
  const conn = harness(t);
  const { root, store, scope, scan } = conn;
  await confirmed(conn, "Draft.md", "same");
  fs.renameSync(path.join(root, "Draft.md"), path.join(root, "draft.md"));
  await scan();
  assert.deepEqual(
    store.mutations(scope).map(({ kind, path }) => ({ kind, path })),
    [
      { kind: "upsert", path: "draft.md" },
      { kind: "delete", path: "Draft.md" },
    ],
  );
});

test("bootstrap through, decimal versions, tombstones and submitted snapshots remain durable on restart", async (t) => {
  const { root, data, cleanup } = workspace(t);
  let store = new LocalSyncStore(data);
  let scope = reserve(store, root);
  const through = "9007199254740997";
  scope = store.beginBootstrap(scope, epoch, through);
  store.advancePull(scope, epoch, through, "9007199254740993", true);
  store.recordBaseline(scope, epoch, {
    path: "gone.md",
    nativePath: "gone.md",
    version: "9007199254740993",
    digest: null,
    size: 0,
  });
  store.close();
  store = new LocalSyncStore(data);
  const worker = owner(store, root);
  cleanup(() => worker.close());
  scope = store.bindings()[0]!;
  assert.equal(scope.lastSeq, "9007199254740993");
  assert.equal(scope.bootstrapThrough, through);
  assert.throws(() =>
    store.advancePull(scope, epoch, "9007199254740998", "9007199254740998", false),
  );
  store.advancePull(scope, epoch, through, through, false);
  assert.equal(store.binding(scope).catchupPending, 1);
  store.advancePull(scope, epoch, through, through, false);
  fs.writeFileSync(path.join(root, "gone.md"), "recreated");
  await reconcile(worker, scope);
  const mutation = store.mutations(scope)[0]!;
  assert.equal(mutation.expectedVersion, "9007199254740993");
  const pending = store.stageSubmission(scope, mutation, bytes("recreated"));
  await worker.close();
  store = new LocalSyncStore(data);
  cleanup(() => store.close());
  scope = store.bindings()[0]!;
  assert.equal(savedBytes(store, scope, pending.digest), "recreated");
  assert.equal(store.submissions(scope)[0]?.id, pending.id);
});

test("reset fences stale replies and apply recovery in the same epoch while retaining their snapshots", async (t) => {
  const { root, store, scope, coordinator, scan } = harness(t);
  fs.writeFileSync(path.join(root, "saved.md"), "local-only");
  await scan();
  const pending = store.stageSubmission(scope, store.mutations(scope)[0]!, bytes("local-only"));
  const apply = store.prepareApply(
    scope,
    {
      path: "remote.md",
      nativePath: "remote.md",
      version: "1",
      digest: contentDigest(bytes("remote")),
      size: 6,
    },
    epoch,
    null,
    bytes("remote"),
    null,
  );
  const reset = store.beginBootstrap(scope, epoch, "1", true);
  assert.throws(() =>
    store.confirmSubmissions(scope, epoch, [{ id: pending.id, path: pending.path, version: "1" }]),
  );
  assert.throws(() =>
    store.confirmSubmissions(reset, epoch, [{ id: pending.id, path: pending.path, version: "1" }]),
  );
  assert.throws(() => store.confirmApply(reset, epoch, apply));
  assert.equal(savedBytes(store, reset, pending.digest), "local-only");
  assert.equal(savedBytes(store, reset, apply.stagedSnapshot), "remote");
  assert.equal(store.bases(reset).length, 0);
  store.releaseSubmission(reset, pending.id);
  store.releaseApply(reset, apply);
  store.advancePull(reset, epoch, "1", "1", false);
  store.advancePull(reset, epoch, "1", "1", false);
  await reconcile(coordinator, reset);
  assert.deepEqual(store.mutations(reset), []);
  assert.throws(() => store.finishRecovery(reset, []), /preview changed/);
  store.finishRecovery(reset, [{ path: "saved.md", digest: contentDigest(bytes("local-only")) }]);
  assert.equal(store.mutations(reset)[0]?.path, "saved.md");
});

test("forced process exit preserves uncertain submission and staged recovery bytes", async (t) => {
  const { root, data, cleanup } = workspace(t);
  fs.writeFileSync(path.join(root, "draft.md"), "local");
  const store = new LocalSyncStore(data);
  reserve(store, root);
  store.close();
  const script = `import {LocalSyncStore,contentDigest} from './server/file-sync/store.ts';
    import {LocalSyncCoordinator} from './server/file-sync/coordinator.ts';
    const [data,root,epoch]=process.argv.slice(1);const s=new LocalSyncStore(data);
    const owner=new LocalSyncCoordinator(s,{subject:'account-a',configuredRoots:()=>[root],automatic:false});
    const scope=s.beginBootstrap(s.bindings()[0],epoch,'0');s.advancePull(scope,epoch,'0','0',false);s.advancePull(scope,epoch,'0','0',false);
    for(let n=0;n<200;n++)if(await owner.scanSlice(scope))break;
    s.stageSubmission(scope,s.mutations(scope)[0],Buffer.from('local'));
    s.prepareApply(scope,{path:'remote.md',nativePath:'remote.md',version:'1',digest:contentDigest(Buffer.from('remote')),size:6},epoch,null,Buffer.from('remote'),null);
    process.getBuiltinModule('fs').writeSync(1,'submission and apply staged');
    process.kill(process.pid,'SIGKILL');
    process.exit(77);`;
  const result = await child(script, [data, root, epoch]);
  assert.match(result.output, /submission and apply staged/);
  // On Windows a self-directed SIGKILL calls TerminateProcess(handle, 1).
  // The parent sees its exit code, not a Unix wait status.
  if (process.platform === "win32") {
    assert.equal(result.signal, null, result.output);
    assert.equal(result.code, 1, result.output);
  } else {
    assert.equal(result.signal, "SIGKILL", result.output);
  }
  const reopened = new LocalSyncStore(data);
  cleanup(() => reopened.close());
  const scope = reopened.bindings()[0]!;
  assert.equal(savedBytes(reopened, scope, reopened.submissions(scope)[0]!.digest), "local");
  assert.equal(
    savedBytes(reopened, scope, reopened.pendingApplies(scope)[0]!.stagedSnapshot),
    "remote",
  );
  assert.equal(fs.readFileSync(path.join(root, "draft.md"), "utf8"), "local");
  assert.equal(fs.existsSync(path.join(root, "remote.md")), false);
});

test("snapshot budget, SQLite lock, corrupt and missing registry leave the local save independent", async (t) => {
  const { root, data, store, scope, scan, coordinator } = harness(t, 1);
  await registerProjectFolderAsync(root);
  const file = path.join(root, "draft.md");
  await writeProjectFile(file, "safe local");
  await scan();
  assert.throws(
    () => store.stageSubmission(scope, store.mutations(scope)[0]!, bytes("safe local")),
    /limit/,
  );
  assert.equal(store.submissions(scope).length, 0);
  const blocker = new DatabaseSync(path.join(data, "sync.sqlite"));
  blocker.exec("BEGIN IMMEDIATE");
  try {
    await writeProjectFile(file, "under lock", { overwrite: true });
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
  }
  assert.equal(fs.readFileSync(file, "utf8"), "under lock");
  await coordinator.close();
  const db = path.join(data, "sync.sqlite");
  fs.writeFileSync(db, "corrupt database");
  assert.equal(
    openExistingLocalSync(data, {
      subject: "account-a",
      configuredRoots: () => [root],
    }),
    undefined,
  );
  await writeProjectFile(file, "with corrupt DB", { overwrite: true });
  assert.equal(fs.readFileSync(db, "utf8"), "corrupt database");
  fs.unlinkSync(db);
  assert.throws(() => new LocalSyncStore(data));
  assert.equal(fs.existsSync(db), false);
  await writeProjectFile(file, "with missing DB", { overwrite: true });
  assert.equal(fs.readFileSync(file, "utf8"), "with missing DB");
});

test("an initialized registry cannot silently continue against a replaced database", (t) => {
  if (process.platform !== "win32") {
    const { data, store, scope } = harness(t);
    const filename = path.join(data, "sync.sqlite");
    fs.renameSync(filename, filename + ".old");
    fs.writeFileSync(filename, "replacement");
    assert.throws(() => store.binding(scope), /reviewed recovery/);
    return;
  }
  // SQLite denies renaming an open database on Windows. Redirect its parent
  // junction instead, leaving both real databases and their markers intact.
  const { data, root, temp, cleanup } = workspace(t);
  const replacement = path.join(temp, "replacement");
  new LocalSyncStore(data).close();
  new LocalSyncStore(replacement).close();
  const alias = path.join(temp, "registry");
  fs.symlinkSync(data, alias, "junction");
  const store = new LocalSyncStore(alias);
  cleanup(() => store.close());
  const scope = reserve(store, root);
  fs.unlinkSync(alias);
  fs.symlinkSync(replacement, alias, "junction");
  assert.throws(() => store.binding(scope), /reviewed recovery/);
  fs.unlinkSync(alias);
  fs.symlinkSync(data, alias, "junction");
});

test("old experimental registry remains isolated for reviewed re-link or export", (t) => {
  const { data, root } = workspace(t);
  fs.mkdirSync(data, { recursive: true });
  const prior = path.join(data, "sync.sqlite");
  const db = new DatabaseSync(prior);
  db.exec(
    "CREATE TABLE old_snapshots(bytes BLOB);INSERT INTO old_snapshots VALUES (x'010203');PRAGMA user_version=3",
  );
  db.close();
  fs.writeFileSync(path.join(data, "registry-initialized"), "1\n");
  const before = fs.readFileSync(prior);
  assert.throws(() => new LocalSyncStore(data), /reviewed re-link/);
  assert.equal(
    openExistingLocalSync(path.join(data, "path-v1"), {
      subject: "account-a",
      configuredRoots: () => [root],
    }),
    undefined,
  );
  const fresh = new LocalSyncStore(path.join(data, "path-v1"));
  fresh.close();
  assert.deepEqual(fs.readFileSync(prior), before);
});

test("staging refuses a physical file change after the full read", async (t) => {
  const { root, store, scope, scan } = harness(t);
  const file = path.join(root, "draft.md");
  fs.writeFileSync(file, "first");
  await scan();
  const observed = await readStableSnapshot(scope, "draft.md");
  assert.ok(observed);
  fs.writeFileSync(file, "other");
  assert.throws(() => store.observe(scope, "draft.md", observed, "scan"), /source changed/);
  assert.throws(
    () => store.stageSubmission(scope, store.mutations(scope)[0]!, bytes("first")),
    /source changed/,
  );
});

test("automatic scheduling checks open active roots and slows idle roots without polling closed projects", async (t) => {
  const { temp, root, data, cleanup } = workspace(t);
  const closed = path.join(temp, "closed");
  fs.mkdirSync(closed);
  await registerProjectFolderAsync(root);
  const file = path.join(root, "readable.md");
  fs.writeFileSync(file, "An ordinary searchable note");
  const store = new LocalSyncStore(data);
  reserve(store, root, "account-a", "open");
  reserve(store, closed, "account-a", "closed");
  let now = 0;
  const called: string[] = [];
  const worker = new LocalSyncCoordinator(store, {
    subject: "account-a",
    configuredRoots: () => [root, closed],
    openRoots: () => [root],
    automatic: false,
    now: () => now,
    sync: async (binding) => {
      called.push(binding.project);
      return true;
    },
  });
  cleanup(() => worker.close());
  const tick = () => (worker as unknown as { tick(): Promise<void> }).tick();
  await tick();
  assert.deepEqual(called.sort(), ["closed", "open"]);
  called.length = 0;
  worker.wake(root);
  await tick();
  assert.deepEqual(called, ["open"]);
  called.length = 0;
  now = 30_000;
  await tick();
  assert.deepEqual(called, ["open"]);
  called.length = 0;
  now = 175_000;
  const operations = createProjectOperations();
  await withAgentProjectScope(undefined, async () => {
    assert.match(JSON.stringify(await operations.read(file)), /searchable note/);
    const result = await operations.keywordSearch({ query: "searchable", folder: root });
    assert.equal(result.totalMatches, 1);
  }, "mcp");
  now = 180_000;
  await tick();
  assert.deepEqual(called, []);
  now = 210_000;
  await tick();
  assert.deepEqual(called, ["open"]);
  called.length = 0;
  worker.wake(closed);
  await tick();
  assert.deepEqual(called, ["closed"]);
});

test("a closed project schedules its deferred transfer after Retry-After and preserves idle polling", async (t) => {
  const { root, data, cleanup } = workspace(t);
  const store = new LocalSyncStore(data);
  reserve(store, root);
  let now = 0;
  let calls = 0;
  const worker = new LocalSyncCoordinator(store, {
    subject: "account-a",
    configuredRoots: () => [root],
    openRoots: () => [],
    automatic: false,
    now: () => now,
    sync: async (binding) => {
      calls++;
      if (calls === 1) store.throttle(binding, now, 60_000);
      else store.clearExpiredThrottle(binding, now);
      return true;
    },
  });
  cleanup(() => worker.close());
  const tick = () => (worker as unknown as { tick(): Promise<void> }).tick();
  await tick();
  now = 59_999;
  await tick();
  assert.equal(calls, 1);
  now++;
  await tick();
  assert.equal(calls, 2);
  now += 180_000;
  await tick();
  assert.equal(calls, 2);
});
