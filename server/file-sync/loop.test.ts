import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { saveFileContent } from "../file-save.ts";
import { runWithFolderRoot } from "../folder.ts";
import { textVersion } from "../text-file-transaction.ts";
import { LocalSyncStore, contentDigest, type Binding } from "./store.ts";
import { LocalSyncCoordinator } from "./coordinator.ts";
import { SyncLoop, type SyncLoopOptions } from "./loop.ts";
import { SyncApply } from "./apply.ts";
import {
  RemoteSyncError,
  type ChangesQuery,
  type ChangesPage,
  type CommitRequest,
  type RemoteChange,
  type SyncTransport,
} from "./protocol.ts";
import { readStableSnapshot } from "./discovery.ts";
import { directoryId } from "../cloud-upload/root-identity.ts";

const now = new Date("2026-12-23T00:00:00.000Z");
class Peer implements SyncTransport {
  epoch = randomUUID();
  head = 0n;
  floor = 0n;
  readonly rows = new Map<string, RemoteChange>();
  private readonly bytes = new Map<string, Uint8Array>();
  private readonly uploads = new Map<string, { path: string; sha256: string; bytes: Uint8Array }>();
  readonly requests: ChangesQuery[] = [];
  readonly commits: CommitRequest[] = [];
  maxBytes = 100000000;
  maxFiles = 100_000;
  pageLimit = 500;
  afterCommit?: () => void;
  beforeDownload?: (row: RemoteChange) => void;
  async changes(_binding: Binding, query: ChangesQuery): Promise<ChangesPage> {
    this.requests.push({ ...query });
    const through = BigInt(query.through ?? this.head.toString()),
      after = BigInt(query.after);
    if (
      (query.syncEpoch && query.syncEpoch !== this.epoch) ||
      through < this.floor ||
      through > this.head ||
      (query.mode === "delta" && after < this.floor)
    )
      throw new RemoteSyncError("sync_reset_required");
    const selected = [...this.rows.values()]
      .filter(
        (row) =>
          BigInt(row.version) > after &&
          BigInt(row.version) <= through &&
          (query.mode === "delta" || row.deletedAt === null),
      )
      .sort((a, b) =>
        BigInt(a.version) < BigInt(b.version)
          ? -1
          : BigInt(a.version) > BigInt(b.version)
            ? 1
            : Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
      );
    const limit = Math.min(Number(query.limit ?? 500), this.pageLimit);
    let end = Math.min(selected.length, limit);
    while (
      end > 0 &&
      end < selected.length &&
      selected[end - 1]!.version === selected[end]!.version
    )
      end--;
    // Tiny test pages still return the whole first sequence group.
    if (end === 0 && selected.length) {
      do {
        end++;
      } while (end < selected.length && selected[end]!.version === selected[0]!.version);
    }
    const rows = selected.slice(0, end);
    return {
      syncEpoch: this.epoch,
      headSeq: this.head.toString(),
      through: through.toString(),
      nextSeq: end < selected.length ? rows.at(-1)!.version : through.toString(),
      hasMore: end < selected.length,
      rows,
    };
  }
  async download(_binding: Binding, row: RemoteChange) {
    this.beforeDownload?.(row);
    if (this.rows.get(row.path)?.version !== row.version)
      throw new RemoteSyncError("sync_conflict");
    return this.bytes.get(row.sha256!)!.slice();
  }
  async upload(_binding: Binding, path: string, sha256: string, bytes: Uint8Array) {
    assert.equal(contentDigest(bytes), sha256);
    const id = randomUUID();
    this.uploads.set(id, { path, sha256, bytes: bytes.slice() });
    return id;
  }
  async usage() {
    const live = [...this.rows.values()].filter((row) => row.deletedAt === null);
    return {
      usedBytes: live.reduce((sum, row) => sum + row.size, 0).toString(),
      limitBytes: this.maxBytes.toString(),
      fileCount: live.length,
      fileLimit: this.maxFiles,
    };
  }
  async commit(_binding: Binding, request: CommitRequest) {
    this.commits.push(structuredClone(request));
    if (request.syncEpoch !== this.epoch || BigInt(request.lastSeq) < this.floor)
      throw new RemoteSyncError("sync_reset_required");
    const conflicts = request.mutations
      .filter((item) => (this.rows.get(item.path)?.version ?? "0") !== item.expectedVersion)
      .map(
        (item) =>
          this.rows.get(item.path) ?? {
            path: item.path,
            absent: true as const,
          },
      );
    if (conflicts.length) throw new RemoteSyncError("sync_conflict", conflicts);
    const changes = request.mutations.map((item) => {
      if (item.kind === "delete") return { path: item.path, bytes: null };
      const uploaded = this.uploads.get(item.uploadId)!;
      assert.equal(uploaded.path, item.path);
      return { path: item.path, bytes: uploaded.bytes };
    });
    const live = new Map(
      [...this.rows]
        .filter(([, row]) => row.deletedAt === null)
        .map(([key, row]) => [key, row.size]),
    );
    const used = [...live.values()].reduce((a, b) => a + b, 0);
    const count = live.size;
    for (const item of changes)
      if (item.bytes === null) live.delete(item.path);
      else live.set(item.path, item.bytes.byteLength);
    const next = [...live.values()].reduce((a, b) => a + b, 0);
    const exceeded: ("files" | "bytes")[] = [];
    if (next > used && next > this.maxBytes) exceeded.push("bytes");
    if (live.size > count && live.size > this.maxFiles) exceeded.push("files");
    if (exceeded.length) throw new RemoteSyncError("sync_quota_exceeded", [], exceeded);
    for (const key of live.keys())
      for (const other of live.keys())
        if (key !== other && other.startsWith(key + "/"))
          throw new RemoteSyncError("sync_path_conflict");
    this.edit(changes);
    this.afterCommit?.();
    return {
      headSeq: this.head.toString(),
      results: changes.map(({ path }) => ({
        path,
        version: this.head.toString(),
      })),
    };
  }
  edit(changes: { path: string; bytes: Uint8Array | null }[]) {
    this.head++;
    for (const item of changes) {
      const digest = item.bytes === null ? null : contentDigest(item.bytes);
      if (digest !== null) this.bytes.set(digest, item.bytes!);
      this.rows.set(item.path, {
        path: item.path,
        version: this.head.toString(),
        sha256: digest,
        size: item.bytes?.byteLength ?? 0,
        updatedByDevice: "peer",
        updatedAt: now.toISOString(),
        deletedAt: item.bytes === null ? now.toISOString() : null,
      });
    }
  }
  texts() {
    return Object.fromEntries(
      [...this.rows]
        .filter(([, row]) => row.deletedAt === null)
        .map(([key, row]) => [key, Buffer.from(this.bytes.get(row.sha256!)!).toString()]),
    );
  }
}
const bytes = (text: string) => Buffer.from(text);
function workspace(t: TestContext) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-sync-loop-"));
  const peer = new Peer();
  const profiles: { close(): Promise<void> }[] = [];
  function profile(name: string, maxSnapshotBytes?: number, recovery: boolean | "retrieve" = false) {
    const root = path.join(temp, name),
      data = path.join(temp, name + "-private"),
      trash = path.join(temp, name + "-trash");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(trash, { recursive: true });
    let store: LocalSyncStore, worker: LocalSyncCoordinator, loop: SyncLoop;
    const dirty = new Set<string>();
    let approve = false,
      trashFails = false;
    const capabilities: SyncLoopOptions = {
      now: () => now,
      isDirty: async (_binding, relative) => dirty.has(relative),
      trash: async (binding, relative, expected) => {
        if (trashFails) throw new Error("trash unavailable");
        const stable = await readStableSnapshot(binding, relative);
        assert.equal(stable?.identity, expected.identity);
        assert.equal(stable?.version, expected.version);
        fs.renameSync(path.join(root, relative), path.join(trash, randomUUID()));
      },
      approveDeletes: async () => approve,
    };
    function open() {
      store = new LocalSyncStore(data, maxSnapshotBytes);
      if (!store.bindings().length)
        store.reserve({
          root,
          account: "synthetic",
          project: "cloud",
          device: name,
          recovery,
        });
      worker = new LocalSyncCoordinator(store, {
        subject: "synthetic",
        configuredRoots: () => [root],
        automatic: false,
        listenEvents: false,
      });
      loop = new SyncLoop(store, worker, peer, capabilities);
    }
    open();
    const result = {
      root,
      data,
      dirty,
      capabilities,
      get store() {
        return store;
      },
      get scope() {
        return store.bindings()[0]!;
      },
      get loop() {
        return loop;
      },
      set approve(value: boolean) {
        approve = value;
      },
      set trashFails(value: boolean) {
        trashFails = value;
      },
      put(relative: string, text: string) {
        const file = path.join(root, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      },
      read(relative: string) {
        return fs.readFileSync(path.join(root, relative), "utf8");
      },
      rm(relative: string) {
        fs.unlinkSync(path.join(root, relative));
      },
      async sync() {
        return loop.run(store.bindings()[0]!);
      },
      async restart() {
        await loop.close();
        await worker.close();
        open();
      },
      async close() {
        await loop.close();
        await worker.close();
      },
    };
    profiles.push(result);
    return result;
  }
  t.after(async () => {
    for (const p of profiles) await p.close();
    fs.rmSync(temp, { force: true, recursive: true });
  });
  return { temp, peer, profile };
}
function texts(root: string) {
  const result: Record<string, string> = {};
  const walk = (parent: string, relative: string) => {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const file = path.join(parent, entry.name),
        name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) walk(file, name);
      else if (entry.isFile()) result[name.normalize("NFC")] = fs.readFileSync(file, "utf8");
    }
  };
  walk(root, "");
  return result;
}
async function settle(...profiles: ReturnType<ReturnType<typeof workspace>["profile"]>[]) {
  for (let i = 0; i < 5; i++) for (const p of profiles) await p.sync();
}
test("retrieval downloads originals and never submits edits after restart, resume or reset", async (t) => {
  const { peer, profile } = workspace(t);
  peer.edit([{ path: "note.md", bytes: bytes("original") }]);
  const reader = profile("reader", undefined, "retrieve");
  assert.equal((await reader.sync()).reason, "retrieve-only");
  assert.equal(reader.read("note.md"), "original");
  assert.throws(() => reader.store.finishRecovery(reader.scope, []));
  reader.put("note.md", "my edit");
  reader.put("other.md", "private");
  await reader.restart();
  reader.store.pause(reader.scope);
  reader.store.resume(reader.scope, "synthetic");
  assert.equal((await reader.sync()).reason, "retrieve-only");
  assert.deepEqual(reader.store.mutations(reader.scope), []);
  assert.equal(reader.read("note.md"), "my edit");
  peer.epoch = randomUUID();
  peer.edit([{ path: "more.md", bytes: bytes("another original") }]);
  await settle(reader);
  assert.equal(reader.read("more.md"), "another original");
  assert.equal(reader.read("other.md"), "private");
  assert.equal((await reader.sync()).reason, "retrieve-only");
  assert.equal(peer.commits.length, 0);
  assert.deepEqual(peer.texts(), { "note.md": "original", "more.md": "another original" });
});

test("two real roots converge through files, updates, folder moves and deletes", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A"),
    b = profile("B");
  a.put("notes/draft.md", "version one");
  a.put("AGENTS.md", "instructions");
  a.put("zero", "");
  await settle(a, b);
  assert.deepEqual(texts(a.root), texts(b.root));
  assert.deepEqual(peer.texts(), texts(a.root));
  b.put("notes/draft.md", "version two");
  fs.renameSync(path.join(b.root, "notes"), path.join(b.root, "renamed"));
  b.rm("zero");
  await settle(b, a);
  assert.deepEqual(texts(a.root), {
    "AGENTS.md": "instructions",
    "renamed/draft.md": "version two",
  });
  assert.deepEqual(texts(a.root), texts(b.root));
  const count = peer.commits.length;
  assert.equal((await a.sync()).status, "synced");
  assert.equal((await b.sync()).status, "synced");
  assert.equal(peer.commits.length, count);
});
test("concurrent offline edits preserve both readable versions and an idle pass creates no more conflict copies", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A"),
    b = profile("B");
  a.put("draft.md", "base");
  await settle(a, b);
  a.put("draft.md", "author A");
  b.put("draft.md", "author B");
  await settle(a, b);
  const saved = texts(a.root);
  assert.equal(saved["draft.md"], "author A");
  assert.equal(Object.values(saved).filter((value) => value === "author B").length, 1);
  assert.deepEqual(saved, texts(b.root));
  assert.deepEqual(saved, peer.texts());
  assert.equal((await b.sync()).reason, "conflict-copy");
  assert.equal(Object.keys(texts(b.root)).length, 2);
});
test("phone edits defer to a dirty desktop editor, then a superseded conflict and lost copy reply recover across restart", async (t) => {
  const { peer, profile } = workspace(t),
    desktop = profile("Desktop");
  desktop.put("draft.md", "base");
  await settle(desktop);

  desktop.dirty.add("draft.md");
  peer.edit([{ path: "draft.md", bytes: bytes("phone edit") }]);
  const cursor = desktop.scope.lastSeq;
  const commits = peer.commits.length;
  assert.equal((await desktop.sync()).reason, "dirty-editor");
  assert.equal(desktop.scope.lastSeq, cursor);
  assert.deepEqual(texts(desktop.root), { "draft.md": "base" });
  assert.equal(peer.commits.length, commits);

  const saved = await runWithFolderRoot(desktop.root, () =>
    saveFileContent("draft.md", "desktop draft", { baseVersion: textVersion("base") }),
  );
  assert.equal(saved.version, textVersion("desktop draft"));
  desktop.dirty.clear();

  // An editor becomes busy again after publishing the conflict sibling but
  // before replacing the source. Both bodies must survive in the apply journal.
  const originalCheck = desktop.capabilities.isDirty;
  desktop.capabilities.isDirty = async (_binding, relative) =>
    relative === "draft.md" && fs.readdirSync(desktop.root).some((name) => name.includes("conflict"));
  assert.equal((await desktop.sync()).reason, "dirty-editor");
  const intents = desktop.store.pendingApplies(desktop.scope);
  assert.equal(intents.length, 1);
  const intent = intents[0]!;
  const { conflictPath: copy, previousSnapshot, stagedSnapshot } = intent;
  assert.ok(copy && previousSnapshot && stagedSnapshot);
  assert.deepEqual(texts(desktop.root), { "draft.md": "desktop draft", [copy]: "desktop draft" });
  assert.equal(
    Buffer.from(desktop.store.snapshot(desktop.scope, previousSnapshot)!).toString(),
    "desktop draft",
  );
  assert.equal(Buffer.from(desktop.store.snapshot(desktop.scope, stagedSnapshot)!).toString(), "phone edit");

  peer.edit([{ path: "draft.md", bytes: bytes("third edit") }]);
  assert.equal((await desktop.sync()).reason, "dirty-editor");
  assert.equal(desktop.scope.lastSeq, cursor);
  assert.deepEqual(desktop.store.pendingApplies(desktop.scope), intents);
  desktop.capabilities.isDirty = originalCheck;
  await desktop.restart();

  // Keep the conflict sibling readable if the cloud file limit prevents its
  // upload, then lose the reply after the eventual commit has succeeded.
  peer.maxFiles = 1;
  assert.equal((await desktop.sync()).reason, "quota");
  const expected = { "draft.md": "third edit", [copy]: "desktop draft" };
  assert.deepEqual(texts(desktop.root), expected);
  assert.deepEqual(peer.texts(), { "draft.md": "third edit" });
  assert.equal(desktop.store.pendingApplies(desktop.scope).length, 0);
  await desktop.restart();
  peer.maxFiles = 2;
  peer.afterCommit = () => {
    peer.afterCommit = undefined;
    throw new RemoteSyncError("offline");
  };
  assert.equal((await desktop.sync()).status, "offline");
  assert.deepEqual(peer.texts(), expected);
  assert.deepEqual(texts(desktop.root), expected);
  assert.deepEqual(
    desktop.store.submissions(desktop.scope).map((row) => row.path),
    [copy],
  );

  const committed = peer.commits.length;
  await desktop.restart();
  await settle(desktop);
  assert.equal((await desktop.sync()).reason, "conflict-copy");
  assert.deepEqual(texts(desktop.root), expected);
  assert.deepEqual(peer.texts(), expected);
  assert.equal(desktop.store.submissions(desktop.scope).length, 0);
  assert.equal(peer.commits.length, committed);
});
test("remote tombstone preserves an offline local edit and recreates against the deletion version", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A"),
    b = profile("B");
  a.put("draft.md", "base");
  await settle(a, b);
  b.put("draft.md", "offline edit");
  a.rm("draft.md");
  await a.sync();
  assert.notEqual(peer.rows.get("draft.md")?.deletedAt, null);
  await settle(b, a);
  assert.equal(a.read("draft.md"), "offline edit");
  assert.equal(b.read("draft.md"), "offline edit");
  assert.equal(peer.commits.at(-1)?.mutations[0]?.expectedVersion, "2");
});
test("lost commit response followed by local save or deletion keeps the successor and does not create a false conflict", async (t) => {
  for (const remove of [false, true]) {
    const { peer, profile } = workspace(t),
      a = profile("A"),
      b = profile("B");
    a.put("draft.md", "A");
    peer.afterCommit = () => {
      peer.afterCommit = undefined;
      if (remove) a.rm("draft.md");
      else a.put("draft.md", "B");
      throw new RemoteSyncError("offline");
    };
    assert.equal((await a.sync()).status, "offline");
    assert.equal(a.store.submissions(a.scope).length, 1);
    await a.restart();
    await settle(a, b);
    assert.deepEqual(texts(a.root), remove ? {} : { "draft.md": "B" });
    assert.deepEqual(texts(a.root), texts(b.root));
  }
});
test("dirty drafts and failed Trash defer a complete page until safe", async (t) => {
  const { profile } = workspace(t),
    a = profile("A"),
    b = profile("B");
  a.put("draft.md", "base");
  await settle(a, b);
  b.dirty.add("draft.md");
  a.put("draft.md", "new");
  await a.sync();
  const old = b.scope.lastSeq;
  assert.equal((await b.sync()).reason, "dirty-editor");
  assert.equal(b.scope.lastSeq, old);
  assert.equal(b.read("draft.md"), "base");
  b.dirty.clear();
  await settle(b);
  assert.equal(b.read("draft.md"), "new");
  b.trashFails = true;
  a.rm("draft.md");
  await settle(a);
  assert.equal((await b.sync()).status, "needs-attention");
  assert.equal(b.read("draft.md"), "new");
  assert.equal(b.store.pendingApplies(b.scope).length, 1);
  b.trashFails = false;
  await settle(b);
  assert.equal(fs.existsSync(path.join(b.root, "draft.md")), false);
});
test("bootstrap retains its first through across changed download, restart and concurrent deletion", async (t) => {
  const { peer, profile } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "a.md", bytes: bytes("A") }]);
  peer.edit([{ path: "b.md", bytes: bytes("B") }]);
  peer.beforeDownload = (row) => {
    if (row.path !== "b.md") return;
    peer.beforeDownload = undefined;
    peer.edit([
      { path: "a.md", bytes: null },
      { path: "b.md", bytes: bytes("new B") },
    ]);
    throw new RemoteSyncError("offline");
  };
  assert.equal((await b.sync()).status, "offline");
  assert.equal(b.read("a.md"), "A");
  assert.equal(b.scope.bootstrapThrough, "2");
  assert.equal(b.scope.lastSeq, "0");
  await b.restart();
  await settle(b);
  assert.deepEqual(texts(b.root), { "b.md": "new B" });
  assert.ok(peer.requests.some((query) => query.mode === "bootstrap" && query.through === "2"));
  assert.ok(peer.requests.some((query) => query.mode === "delta" && query.after === "2"));
  assert.equal(peer.commits.length, 0);
});
test("quota-safe rename pairs and bulk-delete approval use the entire proposed deletion set", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A"),
    b = profile("B");
  for (let n = 0; n < 30; n++) a.put(`from/n-${n}.md`, "x".repeat(n + 1));
  await settle(a, b);
  peer.maxBytes = (30 * 31) / 2;
  fs.renameSync(path.join(a.root, "from"), path.join(a.root, "to"));
  const blocked = await a.sync();
  assert.equal(blocked.reason, "bulk-delete");
  assert.equal(blocked.deletes?.paths.length, 30);
  assert.ok(Object.keys(peer.texts()).every((name) => name.startsWith("from/")));
  a.approve = true;
  await settle(a, b);
  assert.equal(Object.keys(peer.texts()).length, 30);
  assert.ok(Object.keys(peer.texts()).every((name) => name.startsWith("to/")));
  assert.deepEqual(texts(a.root), texts(b.root));
});
test("a file-directory collision leaves both sides intact until the local directory is renamed", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A");
  a.put("notes/local.md", "local");
  peer.edit([{ path: "notes", bytes: bytes("remote") }]);
  assert.equal((await a.sync()).status, "needs-attention");
  assert.equal(a.read("notes/local.md"), "local");
  assert.equal(peer.texts().notes, "remote");
  fs.renameSync(path.join(a.root, "notes"), path.join(a.root, "renamed"));
  await settle(a);
  assert.deepEqual(texts(a.root), {
    notes: "remote",
    "renamed/local.md": "local",
  });
});
test("root replacement during a download never publishes to the replacement root", async (t) => {
  const { peer, profile, temp } = workspace(t),
    a = profile("A");
  peer.edit([{ path: "draft.md", bytes: bytes("remote") }]);
  peer.beforeDownload = () => {
    peer.beforeDownload = undefined;
    fs.renameSync(a.root, path.join(temp, "previous-root"));
    fs.mkdirSync(a.root);
  };
  assert.equal((await a.sync()).status, "paused");
  assert.deepEqual(texts(a.root), {});
});
test("a new epoch compares non-destructively and requires review of local-only work", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A");
  a.put("draft.md", "saved");
  await settle(a);
  a.put("extra.md", "local only");
  peer.epoch = randomUUID();
  peer.rows.clear();
  peer.head = 0n;
  const result = await a.sync();
  assert.equal(result.reason, "recovery");
  assert.deepEqual(texts(a.root), {
    "draft.md": "saved",
    "extra.md": "local only",
  });
  assert.equal(peer.rows.size, 0);
  const review = a.store
    .entries(a.scope)
    .filter((row) => row.state === "live")
    .map(({ path, digest }) => ({ path, digest }));
  a.store.finishRecovery(a.scope, review);
  await settle(a);
  assert.deepEqual(peer.texts(), texts(a.root));
});
test("final editor response cannot overwrite an external save that changed the observed source", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A");
  a.put("draft.md", "first");
  await settle(a);
  peer.edit([{ path: "draft.md", bytes: bytes("remote") }]);
  const row = peer.rows.get("draft.md")!;
  let checks = 0;
  const apply = new SyncApply(a.store, {
    ...a.capabilities,
    isDirty: async () => {
      if (fs.readdirSync(a.root).some((name) => name !== "draft.md") && ++checks === 2)
        a.put("draft.md", "external");
      return false;
    },
  });
  await assert.rejects(apply.apply(a.scope, row, bytes("remote")));
  assert.equal(a.read("draft.md"), "external");
  assert.equal(a.store.pendingApplies(a.scope).length, 1);
  await settle(a);
  assert.ok(Object.values(texts(a.root)).includes("external"));
  assert.equal(a.read("draft.md"), "remote");
});
test("interrupted conflict copy can be reused, but a modified copy is never overwritten", async (t) => {
  for (const changed of ["copy", "source", "peer", "none"]) {
    const { peer, profile } = workspace(t),
      a = profile("A");
    a.put("draft.md", "first");
    await settle(a);
    a.put("draft.md", "local");
    peer.edit([{ path: "draft.md", bytes: bytes("remote") }]);
    const row = peer.rows.get("draft.md")!;
    const apply = new SyncApply(a.store, {
      ...a.capabilities,
      isDirty: async (_binding, relative) =>
        relative === "draft.md" && fs.readdirSync(a.root).some((name) => name.includes("conflict")),
    });
    await assert.rejects(apply.apply(a.scope, row, bytes("remote")));
    const copy = fs.readdirSync(a.root).find((name) => name.includes("conflict"))!;
    assert.equal(a.read(copy), "local");
    if (changed === "copy") a.put(copy, "new local copy");
    if (changed === "source") a.put("draft.md", "new local source");
    if (changed === "peer") peer.edit([{ path: "draft.md", bytes: bytes("new peer") }]);
    await a.restart();
    await settle(a);
    const contents = Object.values(texts(a.root));
    assert.equal(contents.length, changed === "copy" || changed === "source" ? 3 : 2);
    assert.equal(a.read(copy), changed === "copy" ? "new local copy" : "local");
    assert.equal(a.read("draft.md"), changed === "peer" ? "new peer" : "remote");
    assert.ok(contents.includes("local"));
    if (changed === "source") assert.ok(contents.includes("new local source"));
    assert.equal(a.store.pendingApplies(a.scope).length, 0);
  }
});

test("refused batch projection survives restart without retrying the same work", async (t) => {
  const { peer, profile } = workspace(t);
  const a = profile("A");
  peer.maxBytes = 1;
  const projectedUsage = { usedBytes: "5", limitBytes: "1", projectCount: 1, fileCount: 1 };
  let attempts = 0;
  peer.commit = async () => {
    attempts++;
    throw new RemoteSyncError("sync_quota_exceeded", [], ["bytes"], undefined, 409, projectedUsage);
  };
  a.put("new.md", "hello");
  assert.deepEqual((await a.sync()).projectedUsage, projectedUsage);
  await a.restart();
  assert.deepEqual((await a.sync()).projectedUsage, projectedUsage);
  assert.equal(attempts, 1);
  assert.equal(a.read("new.md"), "hello");
});

test("multiple refused batches do not present one projection as the combined result", async (t) => {
  const { peer, profile } = workspace(t);
  const a = profile("A");
  a.put("old.md", "x");
  await settle(a);
  peer.maxFiles = 1;
  peer.maxBytes = 1;
  a.put("old.md", "growing");
  a.put("new.md", "new");
  peer.commit = async () => {
    throw new RemoteSyncError("sync_quota_exceeded", [], undefined, undefined, 409,
      { usedBytes: "7", limitBytes: "1", projectCount: 1, fileCount: 1 });
  };
  for (let i = 0; i < 2; i++) {
    const outcome = await a.sync();
    assert.deepEqual(outcome.exceeded?.sort(), ["bytes", "files"]);
    assert.equal(outcome.projectedUsage, undefined);
    await a.restart();
  }
});

test("definite quota rejects release frozen bytes so shrinking or deleting locally frees the binding", async (t) => {
  for (const remove of [false, true]) {
    const { peer, profile } = workspace(t),
      a = profile("A");
    a.put("draft.md", "one");
    await settle(a);
    peer.maxBytes = 4;
    a.put("draft.md", "too large");
    assert.equal((await a.sync()).reason, "quota");
    assert.equal(a.store.submissions(a.scope).length, 0);
    if (remove) a.rm("draft.md");
    else a.put("draft.md", "ok");
    await settle(a);
    assert.equal((await a.sync()).status, "synced");
    assert.deepEqual(peer.texts(), remove ? {} : { "draft.md": "ok" });
  }
});
test("current row from a conflict is reconciled even when a delta returns no rows", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A");
  a.put("draft.md", "base");
  await settle(a);
  peer.edit([{ path: "draft.md", bytes: bytes("peer edit") }]);
  // Simulate an already durable cursor with a stale local baseline.
  a.store.advancePull(a.scope, peer.epoch, "2", "2", false);
  a.put("draft.md", "local edit");
  await settle(a);
  assert.equal(a.read("draft.md"), "peer edit");
  assert.ok(Object.values(texts(a.root)).includes("local edit"));
});
test("dirty editor with otherwise identical disk contents does not report Synced", async (t) => {
  const { profile } = workspace(t),
    a = profile("A");
  a.put("draft.md", "base");
  await settle(a);
  a.dirty.add("draft.md");
  assert.equal((await a.sync()).reason, "dirty-editor");
});

test("a full quota cannot block unrelated shrinking replacements in the same inventory", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A");
  peer.maxBytes = 10;
  a.put("z-existing.txt", "0123456789");
  await settle(a);
  const upload = peer.upload.bind(peer);
  peer.upload = async (binding, relative, digest, data) => {
    const used = [...peer.rows.values()].reduce((sum, row) => sum + row.size, 0);
    const prior = peer.rows.get(relative)?.size ?? 0;
    if (data.byteLength > prior && used - prior + data.byteLength > peer.maxBytes)
      throw new RemoteSyncError("sync_quota_exceeded");
    return upload(binding, relative, digest, data);
  };
  a.put("a-growing.txt", "new");
  assert.equal((await a.sync()).reason, "quota");
  a.put("z-existing.txt", "small");
  await settle(a);
  assert.equal((await a.sync()).status, "synced");
  assert.deepEqual(peer.texts(), { "a-growing.txt": "new", "z-existing.txt": "small" });
});

test("a quota-blocked move remains paired after an atomic save and restart", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A");
  a.put("old.md", "old");
  a.put("delete.md", "remove");
  await settle(a);
  peer.maxBytes = 9;
  fs.renameSync(path.join(a.root, "old.md"), path.join(a.root, "moved.md"));
  a.put("moved.md", "this exceeds capacity");
  assert.equal((await a.sync()).reason, "quota");
  assert.equal(a.store.submissions(a.scope).length, 0);
  assert.deepEqual(peer.texts(), { "old.md": "old", "delete.md": "remove" });
  fs.writeFileSync(path.join(a.root, "temporary"), "also exceeds capacity");
  fs.renameSync(path.join(a.root, "temporary"), path.join(a.root, "moved.md"));
  a.put("copy.md", "old");
  a.rm("delete.md");
  await a.restart();
  assert.equal((await a.sync()).reason, "quota");
  assert.deepEqual(peer.texts(), { "old.md": "old", "copy.md": "old" });
  assert.equal(a.read("moved.md"), "also exceeds capacity");
  a.store.clearQuota(a.scope);
  assert.equal((await a.sync()).reason, "quota");
  await a.restart();
  assert.equal((await a.sync()).reason, "quota");
  assert.deepEqual(peer.texts(), { "old.md": "old", "copy.md": "old" });
  a.put("moved.md", "fits");
  await settle(a);
  assert.deepEqual(peer.texts(), { "moved.md": "fits", "copy.md": "old" });
  assert.deepEqual(peer.commits.at(-1)?.mutations.map(({ kind, path }) => ({ kind, path })), [
    { kind: "upsert", path: "moved.md" }, { kind: "delete", path: "old.md" },
  ]);
  assert.equal(a.store.moveGuards(a.scope).length, 0);
});

test("a disappeared blocked-move destination requires review of the remaining cloud copy", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A");
  a.put("old.md", "old");
  await settle(a);
  peer.maxBytes = 3;
  fs.renameSync(path.join(a.root, "old.md"), path.join(a.root, "moved.md"));
  a.put("moved.md", "too large");
  assert.equal((await a.sync()).reason, "quota");
  // Discovery deliberately does not enumerate excluded folders.
  fs.mkdirSync(path.join(a.root, ".private"));
  fs.renameSync(path.join(a.root, "moved.md"), path.join(a.root, ".private", "moved.md"));
  await a.restart();
  const pending = await a.sync();
  assert.equal(pending.reason, "bulk-delete");
  assert.deepEqual(pending.deletes?.paths.map(({ path }) => path), ["old.md"]);
  assert.deepEqual(peer.texts(), { "old.md": "old" });
  assert.equal(a.read(".private/moved.md"), "too large");
  a.approve = true;
  await settle(a);
  assert.deepEqual(peer.texts(), {});
  assert.equal(a.read(".private/moved.md"), "too large");
  assert.equal(a.store.moveGuards(a.scope).length, 0);
});

test("restoring the old path retires an unfinished move association", async (t) => {
  const { peer, profile } = workspace(t),
    a = profile("A");
  a.put("old.md", "old");
  await settle(a);
  peer.maxBytes = 3;
  fs.renameSync(path.join(a.root, "old.md"), path.join(a.root, "moved.md"));
  a.put("moved.md", "too large");
  assert.equal((await a.sync()).reason, "quota");
  assert.equal(a.store.moveGuards(a.scope).length, 1);
  a.put("old.md", "old");
  assert.equal((await a.sync()).reason, "quota");
  assert.equal(a.store.moveGuards(a.scope).length, 0);
  a.rm("moved.md");
  await a.restart();
  assert.equal((await a.sync()).status, "synced");
  assert.deepEqual(peer.texts(), { "old.md": "old" });
});

test("a file-quota block cannot starve a growing replacement or delete behind 1000 creates", async (t) => {
  const { peer, profile } = workspace(t);
  const a = profile("A");
  a.put("z-existing.txt", "original");
  a.put("z-delete.txt", "to be deleted");
  await settle(a);
  peer.maxFiles = 2;
  for (let i = 0; i < 1000; i++) a.put(`incoming/${i}.txt`, `draft-${i}`);
  a.put("z-existing.txt", "existing and growing");
  a.rm("z-delete.txt");
  const outcome = await a.sync();
  assert.equal(outcome.reason, "quota");
  assert.deepEqual(outcome.exceeded, ["files"]);
  assert.equal(peer.texts()["z-existing.txt"], "existing and growing");
  assert.equal(peer.texts()["z-delete.txt"], undefined);
  assert.equal(a.read("incoming/999.txt"), "draft-999");
  const commits = peer.commits.length;
  // Refused creates neither consume snapshots nor churn upload/commit quota.
  assert.equal(a.store.submissions(a.scope).length, 0);
  await a.restart();
  assert.equal((await a.sync()).reason, "quota");
  assert.equal(peer.commits.length, commits);
  a.store.clearQuota(a.scope);
  assert.equal((await a.sync()).reason, "quota");
  assert.equal(peer.commits.length, commits + 1);
});

test("a quota rejection followed by changed account capacity retries without stale evidence", async (t) => {
  const { peer, profile } = workspace(t);
  const a = profile("A");
  peer.maxFiles = 0;
  a.put("draft.md", "new");
  const commit = peer.commit.bind(peer);
  peer.commit = async (binding, request) => {
    try {
      return await commit(binding, request);
    } catch (error) {
      peer.maxFiles = 1; // An upgrade lands before the refreshed usage.
      throw error;
    }
  };
  await settle(a);
  assert.equal(peer.texts()["draft.md"], "new");
});

test("transfer Retry-After and exponential fallback survive restart without blocking pulls", async (t) => {
  const { peer, profile } = workspace(t);
  const a = profile("A");
  let clock = now.getTime();
  a.capabilities.now = () => new Date(clock);
  a.put("new.md", "local");
  const upload = peer.upload.bind(peer);
  let attempts = 0;
  peer.upload = async (...args) => {
    attempts++;
    if (attempts === 1) throw new RemoteSyncError("rate_limited", [], undefined, 60_000);
    if (attempts <= 3) throw new RemoteSyncError("rate_limited");
    return upload(...args);
  };
  assert.deepEqual(await a.sync(), {
    status: "needs-attention", reason: "throttled",
    retryAt: new Date(clock + 60_000).toISOString(),
  });
  peer.edit([{ path: "remote.md", bytes: bytes("phone") }]);
  await a.restart();
  clock += 59_999;
  assert.equal((await a.sync()).reason, "throttled");
  assert.equal(a.read("remote.md"), "phone");
  assert.equal(attempts, 1);
  clock++;
  assert.equal((await a.sync()).retryAt, new Date(clock + 10_000).toISOString());
  clock += 10_000;
  assert.equal((await a.sync()).retryAt, new Date(clock + 20_000).toISOString());
  clock += 20_000;
  await settle(a);
  assert.equal(peer.texts()["new.md"], "local");
  assert.equal(a.store.retryWindow(a.scope.account), undefined);
});

test("first transfer observes only durably committed batches before a throttled batch", async (t) => {
  const { peer, profile } = workspace(t);
  const a = profile("A");
  let clock = now.getTime();
  a.capabilities.now = () => new Date(clock);
  const transferred: string[] = [];
  a.capabilities.committed = (_binding, rows) => transferred.push(...rows.map((row) => row.path));
  for (let n = 0; n < 51; n++) a.put(`draft-${n}.md`, `entry ${n}`);
  const commit = peer.commit.bind(peer);
  let blocked = false;
  peer.commit = async (...args) => {
    if (peer.commits.length === 1 && !blocked) {
      blocked = true;
      throw new RemoteSyncError("rate_limited", [], undefined, 60_000);
    }
    return commit(...args);
  };
  assert.equal((await a.sync()).reason, "throttled");
  assert.equal(transferred.length, 50);
  assert.equal(Object.keys(peer.texts()).length, 50);
  assert.equal(a.store.submissions(a.scope).length, 1);
  clock += 60_000;
  await settle(a);
  assert.equal(new Set(transferred).size, 51);
  assert.equal(Object.keys(peer.texts()).length, 51);
});

test("confirmation must survive 5 moves among 15 across restart", async (t) => {
  const { profile, peer } = workspace(t);
  const a = profile("Mac");
  for (let i = 0; i < 15; i++) a.put("file" + i, "" + i);
  assert.equal((await a.sync()).status, "synced");
  for (let i = 0; i < 5; i++)
    fs.renameSync(path.join(a.root, "file" + i), path.join(a.root, "next" + i));
  assert.equal((await a.sync()).reason, "bulk-delete");
  a.put("unrelated", "saved");
  await a.restart();
  const outcome = await a.sync();
  assert.equal(peer.texts().unrelated, "saved");
  assert.equal(outcome.reason, "bulk-delete");
  assert.equal(peer.texts()["file0"], "0");
});
test("stage budget smaller than batch works one by one", async (t) => {
  const { profile, peer } = workspace(t);
  const a = profile("tiny", 10);
  a.put("a", "123456");
  a.put("b", "654321");
  const states = [];
  for (let i = 0; i < 4; i++) states.push(await a.sync());
  assert.equal(states.at(-1)?.status, "synced");
  assert.equal(peer.texts().b, "654321");
});
test("interrupted reset recovers stale submitted bytes", async (t) => {
  const { profile, peer } = workspace(t);
  const a = profile("mac");
  a.put("story", "base");
  await a.sync();
  a.put("story", "unconfirmed");
  const saved = peer.commit.bind(peer);
  peer.commit = async () => {
    throw new RemoteSyncError("offline");
  };
  await a.sync();
  peer.commit = saved;
  a.put("story", "successor");
  peer.epoch = randomUUID();
  peer.head = 0n;
  peer.rows.clear();
  a.store.beginBootstrap(a.scope, peer.epoch, "0", true);
  await a.restart();
  const result = await a.sync();
  assert.equal(result.reason, "recovery");
  assert(Object.values(texts(a.root)).includes("unconfirmed"));
  assert.equal(a.store.submissions(a.scope).length, 0);
});
test("dirty window and local unlink", async (t) => {
  const { profile, peer } = workspace(t);
  const a = profile("mac");
  a.put("story", "base");
  await a.sync();
  a.rm("story");
  a.dirty.add("story");
  const result = await a.sync();
  assert.equal(result.reason, "dirty-editor");
  assert.equal(peer.texts().story, "base");
});

for (const filename of [".story.md.icloud", "story.md.icloud"])
  test("eviction placeholder " + filename + " must not delete cloud path", async (t) => {
    const { profile, peer } = workspace(t);
    const a = profile("mac");
    a.put("story.md", "draft");
    await a.sync();
    a.rm("story.md");
    a.put(filename, "placeholder");
    const result = await a.sync();
    assert.equal(result.status, "needs-attention");
    a.rm(filename);
    await a.restart();
    assert.equal((await a.sync()).status, "needs-attention");
    assert.equal(peer.texts()["story.md"], "draft");
  });
test("move from synced to skipped oversized does not lose source", async (t) => {
  const { profile, peer } = workspace(t);
  const a = profile("mac");
  a.put("story.md", "draft");
  await a.sync();
  fs.renameSync(a.root + "/story.md", a.root + "/copy.md");
  fs.truncateSync(a.root + "/copy.md", 50000001);
  assert.equal((await a.sync()).status, "needs-attention");
  assert.equal(peer.texts()["story.md"], "draft");
});

for (const first of ["doc", "private.nosync"]) {
  test("a recreated directory does not inherit moved-file holds when scanned first: " + first, async (t) => {
    const { profile, peer } = workspace(t);
    const a = profile("desktop");
    a.put("doc/old.txt", "old");
    a.put("doc/same.txt", "before");
    a.put("source.txt", "pending");
    await settle(a);
    fs.renameSync(path.join(a.root, "source.txt"), path.join(a.root, "doc/pending.txt"));
    const staged = await readStableSnapshot(a.scope, "doc/pending.txt");
    assert.ok(staged);
    a.store.observe(a.scope, "doc/pending.txt", staged, "prior scan");
    const mutation = a.store.mutations(a.scope).find((row) => row.path === "doc/pending.txt")!;
    const pending = a.store.stageSubmission(a.scope, mutation, staged.bytes);
    a.store.markAttempted(a.scope, [pending]);
    fs.renameSync(path.join(a.root, "doc"), path.join(a.root, "private.nosync"));
    a.put("doc/new.txt", "new");
    a.put("doc/same.txt", "after");
    a.put("doc/pending.txt", "replacement");
    await a.restart();

    // The root has only these two directories. Exercise both orders without
    // depending on how the test volume enumerates directory entries.
    const opendir = fs.promises.opendir;
    let ordered = false;
    t.mock.method(fs.promises, "opendir", async (dir: string) => {
      if (path.resolve(dir) !== path.resolve(a.root)) return opendir(dir);
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      ordered = true;
      return entries.sort((left, right) => Number(right.name === first) - Number(left.name === first));
    });
    assert.equal((await a.sync()).status, "needs-attention");
    assert.equal(ordered, true);
    assert.equal(a.store.deferredPath(a.scope, "doc/old.txt"), true);
    assert.equal(a.store.deferredPath(a.scope, "doc/new.txt"), false);
    assert.equal(a.store.deferredPath(a.scope, "doc/same.txt"), false);
    assert.equal(peer.texts()["doc/old.txt"], "old");
    assert.equal(peer.texts()["doc/new.txt"], "new");
    assert.equal(peer.texts()["doc/same.txt"], "after");
    assert.equal(peer.texts()["doc/pending.txt"], undefined);
    assert.equal(peer.texts()["source.txt"], "pending");
    await a.restart();
    assert.equal(a.store.deferredPath(a.scope, "doc/old.txt"), true);
    assert.equal(a.store.deferredPath(a.scope, "doc/new.txt"), false);
    assert.equal(a.store.deferredPath(a.scope, "doc/same.txt"), false);
    assert.equal(a.store.deferredPath(a.scope, "doc/pending.txt"), true);
    assert.equal((await a.sync()).status, "needs-attention");
    assert.equal(peer.texts()["doc/pending.txt"], undefined);
    assert.equal(peer.texts()["source.txt"], "pending");
    assert.equal(a.read("doc/pending.txt"), "replacement");
    assert.equal(a.store.submissions(a.scope)[0]?.id, pending.id);
    assert.equal(Buffer.from(a.store.snapshot(a.scope, pending.digest!)!).toString(), "pending");
    a.put("doc/pending.txt", "pending");
    await a.sync();
    assert.equal(peer.texts()["doc/pending.txt"], "pending");
    assert.equal(peer.texts()["source.txt"], undefined);
    assert.deepEqual(peer.commits.at(-1)?.mutations.map((row) => [row.kind, row.path]), [
      ["upsert", "doc/pending.txt"], ["delete", "source.txt"],
    ]);
    assert.equal(a.store.submissions(a.scope).length, 0);
  });
}

for (const destination of ["private.nosync", ".hidden", "dist", "doc.icloud"]) {
  test(
    "moving a tracked directory to " + destination + " defers its entire tree across restart",
    async (t) => {
      const { profile, peer } = workspace(t),
        a = profile("desktop");
      a.put("doc/a.txt", "a");
      a.put("doc/b.txt", "b");
      await settle(a);
      fs.renameSync(path.join(a.root, "doc"), path.join(a.root, destination));
      // The original spelling may have been recreated before this inventory.
      a.put("doc/new.txt", "new");
      a.store.beginInventory(a.scope);
      a.store.observeDirectory(
        a.scope,
        "doc",
        directoryId(fs.lstatSync(path.join(a.root, "doc"), { bigint: true })),
        "previous interrupted scan",
      );
      await a.restart();
      assert.equal((await a.sync()).status, "needs-attention");
      assert.equal(peer.texts()["doc/a.txt"], "a");
      assert.equal(peer.texts()["doc/b.txt"], "b");
      assert.equal(peer.texts()["doc/new.txt"], destination === "doc.icloud" ? undefined : "new");
    },
  );
}

test("an existing cloud link cannot delete a downloaded file renamed during recovery review", async (t) => {
  const { profile, peer } = workspace(t),
    a = profile("A"),
    b = profile("B", undefined, true);
  a.put("original.md", "shared");
  await settle(a);
  b.put("extra.md", "local work");
  assert.equal((await b.sync()).reason, "recovery");
  fs.renameSync(path.join(b.root, "original.md"), path.join(b.root, "renamed.md"));
  await b.restart();
  assert.equal((await b.sync()).reason, "recovery");
  assert.deepEqual(peer.texts(), { "original.md": "shared" });
});

test("a placeholder on relink does not silently approve a deleted cloud path on rehydration", async (t) => {
  const { profile, peer } = workspace(t),
    a = profile("A"),
    b = profile("B", undefined, true);
  a.put("original.md", "shared");
  await settle(a);
  a.rm("original.md");
  await settle(a);
  b.put(".original.md.icloud", "placeholder");
  assert.equal((await b.sync()).status, "needs-attention");
  assert.throws(() => b.store.finishRecovery(b.scope, []));
  await b.restart();
  b.rm(".original.md.icloud");
  b.put("original.md", "shared");
  assert.equal((await b.sync()).reason, "recovery");
  assert.deepEqual(peer.texts(), {});
});

test("a failed download of an edited move destination does not remove its prior path", async (t) => {
  const { profile, peer } = workspace(t),
    a = profile("A"),
    b = profile("B");
  a.put("old.md", "original");
  await settle(a);
  await settle(b);
  fs.renameSync(path.join(a.root, "old.md"), path.join(a.root, "moved.md"));
  await settle(a);
  a.put("moved.md", "edited");
  await settle(a);
  peer.beforeDownload = (row) => {
    if (row.path === "moved.md") throw new RemoteSyncError("offline");
  };
  assert.equal((await b.sync()).status, "offline");
  assert.equal(b.read("old.md"), "original");
  delete peer.beforeDownload;
  await settle(b);
  assert.deepEqual(texts(b.root), { "moved.md": "edited" });
});

test("cross-page remote move retains readable source through download failure and restart", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "old.md", bytes: bytes("source") }]);
  await settle(b);
  peer.edit([
    { path: "old.md", bytes: null },
    { path: "next.md", bytes: bytes("source") },
  ]);
  peer.edit([{ path: "next.md", bytes: bytes("edited target") }]);
  peer.pageLimit = 1;
  peer.beforeDownload = (row) => {
    if (row.path === "next.md") throw new RemoteSyncError("offline");
  };
  b.put("unrelated.md", "local work");
  assert.equal((await b.sync()).status, "offline");
  assert.deepEqual(
    b.store.pendingRemoteDeletes(b.scope).map((row) => [row.path, row.version]),
    [["old.md", "2"]],
  );
  assert.equal(b.scope.lastSeq, "2");
  assert.equal(b.scope.catchupPending, 1);
  assert.deepEqual(texts(b.root), { "old.md": "source", "unrelated.md": "local work" });
  assert.deepEqual(peer.commits, []);
  await b.restart();
  assert.equal((await b.sync()).status, "offline");
  assert.equal(b.read("old.md"), "source");
  delete peer.beforeDownload;
  assert.equal((await b.sync()).status, "synced");
  assert.deepEqual(texts(b.root), { "next.md": "edited target", "unrelated.md": "local work" });
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 0);
});

test("40-page pull yield and restart retain deletion until a newer restoration supersedes it", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "old.md", bytes: bytes("source") }]);
  await settle(b);
  peer.edit([{ path: "old.md", bytes: null }]);
  for (let i = 0; i < 42; i++) peer.edit([{ path: "file-" + i, bytes: bytes("peer") }]);
  peer.pageLimit = 1;
  b.put("local.md", "unrelated");
  assert.equal((await b.sync()).status, "syncing");
  assert.equal(b.scope.lastSeq, "41");
  assert.equal(b.scope.catchupPending, 1);
  assert.equal(b.read("old.md"), "source");
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 1);
  assert.deepEqual(peer.commits, []);
  await b.restart();
  peer.edit([{ path: "old.md", bytes: bytes("restored") }]);
  b.trashFails = true;
  assert.equal((await b.sync()).status, "synced");
  assert.equal(b.read("old.md"), "restored");
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 0);
  assert.equal(peer.texts()["local.md"], "unrelated");
});

test("a newer head beyond fixed through keeps the source until the new live row lands", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "old.md", bytes: bytes("source") }]);
  await settle(b);
  peer.edit([
    { path: "old.md", bytes: null },
    { path: "next.md", bytes: bytes("source") },
  ]);
  peer.edit([{ path: "next.md", bytes: bytes("intermediate") }]);
  peer.pageLimit = 1;
  const original = peer.changes.bind(peer);
  let changed = false;
  peer.changes = async (binding, query) => {
    const page = await original(binding, query);
    if (!changed && page.rows.some((row) => row.path === "old.md" && row.deletedAt !== null)) {
      changed = true;
      peer.edit([{ path: "next.md", bytes: bytes("latest") }]);
    }
    return page;
  };
  peer.beforeDownload = (row) => {
    if (row.path === "next.md") throw new RemoteSyncError("offline");
  };
  assert.equal((await b.sync()).status, "offline");
  assert.equal(b.read("old.md"), "source");
  assert.equal(b.scope.lastSeq, "3");
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 1);
  delete peer.beforeDownload;
  assert.equal((await b.sync()).status, "synced");
  assert.deepEqual(texts(b.root), { "next.md": "latest" });
});

test("queued deletion retains dirty or changed local work and blocks push until drain", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "old.md", bytes: bytes("source") }]);
  await settle(b);
  peer.edit([
    { path: "old.md", bytes: null },
    { path: "next.md", bytes: bytes("source") },
  ]);
  peer.edit([{ path: "next.md", bytes: bytes("target") }]);
  peer.pageLimit = 1;
  b.dirty.add("old.md");
  assert.equal((await b.sync()).reason, "dirty-editor");
  assert.equal(b.read("old.md"), "source");
  assert.equal(b.read("next.md"), "target");
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 1);
  b.put("old.md", "new local draft");
  assert.equal((await b.sync()).reason, "dirty-editor");
  assert.deepEqual(peer.commits, []);
  b.dirty.clear();
  await b.restart();
  assert.equal((await b.sync()).status, "synced");
  assert.equal(peer.texts()["old.md"], "new local draft");
  assert.equal(peer.texts()["next.md"], "target");
});

test("failed queued Trash is superseded by a live restore after restart", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "old.md", bytes: bytes("source") }]);
  await settle(b);
  peer.edit([{ path: "old.md", bytes: null }]);
  b.trashFails = true;
  assert.equal((await b.sync()).status, "needs-attention");
  assert.equal(b.read("old.md"), "source");
  assert.equal(b.store.pendingApplies(b.scope).length, 1);
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 1);
  await b.restart();
  peer.edit([{ path: "old.md", bytes: bytes("restored") }]);
  assert.equal((await b.sync()).status, "synced");
  assert.equal(b.read("old.md"), "restored");
  assert.equal(b.store.pendingApplies(b.scope).length, 0);
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 0);
});

test("epoch reset abandons queued remote mutations without deleting readable source files", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "old.md", bytes: bytes("source") }]);
  await settle(b);
  peer.edit([
    { path: "old.md", bytes: null },
    { path: "next.md", bytes: bytes("source") },
  ]);
  peer.edit([{ path: "next.md", bytes: bytes("target") }]);
  peer.pageLimit = 1;
  peer.beforeDownload = () => {
    throw new RemoteSyncError("offline");
  };
  assert.equal((await b.sync()).status, "offline");
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 1);
  await b.restart();
  peer.epoch = randomUUID();
  peer.rows.clear();
  peer.head = 0n;
  peer.edit([{ path: "new.md", bytes: bytes("restored cloud") }]);
  delete peer.beforeDownload;
  assert.equal((await b.sync()).reason, "recovery");
  assert.equal(b.read("old.md"), "source");
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 0);
  assert.deepEqual(peer.texts(), { "new.md": "restored cloud" });
});

for (const [source, target] of [
  ["Case.md", "case.md"],
  ["file", "file/child.md"],
] as const) {
  test(
    "cross-page colliding target must be verified and editable before removing " + source,
    async (t) => {
      const { profile, peer } = workspace(t),
        b = profile("B");
      peer.edit([{ path: source, bytes: bytes("source") }]);
      await settle(b);
      peer.edit([
        { path: source, bytes: null },
        { path: target, bytes: bytes("source") },
      ]);
      peer.edit([{ path: target, bytes: bytes("edited") }]);
      peer.pageLimit = 1;
      peer.beforeDownload = () => {
        throw new RemoteSyncError("offline");
      };
      assert.equal((await b.sync()).status, "offline");
      assert.equal(b.read(source), "source");
      assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 1);
      await b.restart();
      delete peer.beforeDownload;
      const collision = b.scope.pathRules?.caseInsensitive || source === "file";
      if (collision) {
        b.dirty.add(target);
        assert.equal((await b.sync()).reason, "dirty-editor");
        assert.equal(b.read(source), "source");
        b.dirty.clear();
      }
      assert.equal((await b.sync()).status, "synced");
      assert.deepEqual(texts(b.root), { [target]: "edited" });
      assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 0);
      assert.equal(b.store.pendingRemoteLive(b.scope, 1).length, 0);
    },
  );
}

test("reverse case-only delta can advance to the source tombstone on a later page", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "before.md", bytes: bytes("source") }]);
  await settle(b);
  peer.edit([{ path: "Before.md", bytes: bytes("target") }]);
  for (let i = 0; i < 42; i++) peer.edit([{ path: "fill-" + i, bytes: bytes("peer") }]);
  peer.edit([{ path: "before.md", bytes: null }]);
  peer.pageLimit = 1;
  assert.equal((await b.sync()).status, "syncing");
  if (b.scope.pathRules?.caseInsensitive) {
    assert.equal(b.read("before.md"), "source");
    assert.equal(b.store.pendingRemoteLive(b.scope, 1).length, 1);
  }
  await b.restart();
  assert.equal((await b.sync()).status, "synced");
  assert.equal(b.read("Before.md"), "target");
  assert.ok(!Object.hasOwn(texts(b.root), "before.md"));
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 0);
  assert.equal(b.store.pendingRemoteLive(b.scope, 1).length, 0);
});

test("directory collision retains its contents until user moves it, then logical child deletion drains", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "work/draft.md", bytes: bytes("readable") }]);
  await settle(b);
  peer.edit([
    { path: "work/draft.md", bytes: null },
    { path: "work", bytes: bytes("new file") },
  ]);
  peer.edit([{ path: "work", bytes: bytes("edited") }]);
  peer.pageLimit = 1;
  assert.equal((await b.sync()).reason, "path-collision");
  assert.equal(b.read("work/draft.md"), "readable");
  fs.renameSync(path.join(b.root, "work"), path.join(b.root, "retained"));
  await b.restart();
  assert.equal((await b.sync()).status, "synced");
  assert.deepEqual(texts(b.root), { work: "edited", "retained/draft.md": "readable" });
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 0);
  assert.equal(b.store.pendingRemoteLive(b.scope, 1).length, 0);
});

for (const mode of ["same", "saved", "missing", "revert"] as const) {
  test("deferred tombstone releases a superseded full staging budget: " + mode, async (t) => {
    const { profile, peer } = workspace(t),
      b = profile("B", 4);
    b.put("old.md", "a");
    await settle(b);
    b.put("old.md", "edit");
    peer.afterCommit = () => {
      throw new RemoteSyncError("offline");
    };
    assert.equal((await b.sync()).status, "offline");
    delete peer.afterCommit;
    if (mode === "saved") b.put("old.md", "ours");
    if (mode === "missing") b.rm("old.md");
    if (mode === "revert") b.put("old.md", "a");
    peer.edit([
      { path: "old.md", bytes: null },
      { path: "new.md", bytes: bytes("edit") },
    ]);
    peer.edit([{ path: "new.md", bytes: bytes("plus") }]);
    peer.pageLimit = 1;
    b.dirty.add("old.md");
    assert.equal((await b.sync()).reason, "dirty-editor");
    b.dirty.clear();
    await b.restart();
    await settle(b);
    assert.equal(b.read("new.md"), "plus");
    assert.equal(b.store.submissions(b.scope).length, 0);
    assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 0);
    if (mode === "saved") assert.equal(b.read("old.md"), "ours");
    if (mode === "revert") assert.ok(Object.values(texts(b.root)).includes("edit"));
  });
}

test("a source intent from failed Trash does not consume staging budget indefinitely", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B", 4);
  peer.edit([{ path: "old.md", bytes: bytes("one") }]);
  await settle(b);
  peer.edit([{ path: "old.md", bytes: null }]);
  b.trashFails = true;
  assert.equal((await b.sync()).status, "needs-attention");
  assert.equal(b.store.pendingApplies(b.scope).length, 1);
  assert.equal(b.read("old.md"), "one");
  peer.edit([{ path: "new.md", bytes: bytes("plus") }]);
  b.trashFails = false;
  await b.restart();
  assert.equal((await b.sync()).status, "synced");
  assert.deepEqual(texts(b.root), { "new.md": "plus" });
  assert.equal(b.store.pendingApplies(b.scope).length, 0);
});

test("a live row blocked by the staging budget can reach a later source tombstone", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B", 4);
  b.put("old.md", "a");
  await settle(b);
  b.put("old.md", "edit");
  peer.afterCommit = () => {
    throw new RemoteSyncError("offline");
  };
  assert.equal((await b.sync()).status, "offline");
  delete peer.afterCommit;
  peer.edit([{ path: "new.md", bytes: bytes("plus") }]);
  peer.edit([{ path: "old.md", bytes: null }]);
  peer.pageLimit = 1;
  await b.restart();
  await settle(b);
  assert.equal(b.read("new.md"), "plus");
  assert.equal(b.store.pendingRemoteLive(b.scope, 1).length, 0);
  assert.equal(b.store.submissions(b.scope).length, 0);
});

for (const target of ["OLD.md", "old.md/child.md"] as const) {
  test(
    "a collision target stays staged across a crash after native Trash: " + target,
    async (t) => {
      const { profile, peer } = workspace(t),
        b = profile("B");
      peer.edit([{ path: "old.md", bytes: bytes("one") }]);
      await settle(b);
      peer.edit([
        { path: "old.md", bytes: null },
        { path: target, bytes: bytes("one") },
      ]);
      peer.edit([{ path: target, bytes: bytes("target") }]);
      peer.pageLimit = 1;
      const confirm = b.store.confirmApply.bind(b.store);
      let crashed = false;
      b.store.confirmApply = (...args) => {
        if (!crashed && args[2].path === "old.md") {
          crashed = true;
          throw new Error("interrupted after Trash");
        }
        return confirm(...args);
      };
      assert.equal((await b.sync()).status, "needs-attention");
      assert.equal(crashed, true);
      await b.restart();
      peer.beforeDownload = (row) => {
        if (row.path === target) throw new RemoteSyncError("offline");
      };
      assert.equal((await b.sync()).status, "synced");
      assert.deepEqual(texts(b.root), { [target]: "target" });
      assert.equal(b.store.pendingApplies(b.scope).length, 0);
      assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 0);
    },
  );
  test(
    "a collision cannot Trash its source when destination staging is unavailable: " + target,
    async (t) => {
      const { profile, peer } = workspace(t),
        b = profile("B", 4);
      peer.edit([{ path: "old.md", bytes: bytes("one") }]);
      await settle(b);
      peer.edit([
        { path: "old.md", bytes: null },
        { path: target, bytes: bytes("one") },
      ]);
      peer.edit([{ path: target, bytes: bytes("target exceeds budget") }]);
      peer.pageLimit = 1;
      assert.equal((await b.sync()).reason, "staging");
      assert.equal(b.read("old.md"), "one");
      await b.restart();
      assert.equal((await b.sync()).reason, "staging");
      assert.equal(b.read("old.md"), "one");
    },
  );
}

test("disconnect clears pending remote metadata and retains the local source for another binding", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  peer.edit([{ path: "old.md", bytes: bytes("source") }]);
  await settle(b);
  peer.edit([
    { path: "old.md", bytes: null },
    { path: "new.md", bytes: bytes("source") },
  ]);
  peer.edit([{ path: "new.md", bytes: bytes("target") }]);
  peer.pageLimit = 1;
  peer.beforeDownload = () => {
    throw new RemoteSyncError("offline");
  };
  assert.equal((await b.sync()).status, "offline");
  assert.equal(b.store.pendingRemoteDeletes(b.scope).length, 1);
  b.store.pause(b.scope);
  b.store.disconnect(b.scope);
  assert.equal(b.read("old.md"), "source");
  const next = b.store.reserve({
    root: b.root,
    account: "synthetic",
    project: "another",
    device: "B",
  });
  assert.equal(b.store.pendingRemoteDeletes(next).length, 0);
  assert.equal(b.store.pendingRemoteLive(next, 1).length, 0);
});

for (const mode of ["superseded", "new-first", "restored"] as const) {
  test("a full collision staging budget recovers when remote changes: " + mode, async (t) => {
    const { profile, peer } = workspace(t),
      b = profile("B", 6);
    b.put("work", "aa");
    await settle(b);
    peer.pageLimit = 2;
    peer.edit([
      { path: "work", bytes: null },
      { path: "work/x.md", bytes: bytes("aa") },
    ]);
    peer.edit([{ path: "padding", bytes: null }]);
    peer.edit([{ path: "work/x.md", bytes: bytes("bbbb") }]);
    b.trashFails = true;
    assert.equal((await b.sync()).status, "needs-attention");
    assert.equal(b.read("work"), "aa");
    assert.equal(b.store.snapshotBudget(b.scope).available, 0);
    b.trashFails = false;
    await b.restart();
    if (mode === "superseded")
      peer.edit([
        { path: "work/x.md", bytes: null },
        { path: "latest.md", bytes: bytes("newest") },
      ]);
    if (mode === "new-first") peer.edit([{ path: "a-first.md", bytes: bytes("newest") }]);
    if (mode === "restored")
      peer.edit([
        { path: "work/x.md", bytes: null },
        { path: "work", bytes: bytes("back") },
      ]);
    await settle(b);
    assert.equal((await b.sync()).status, "synced");
    assert.deepEqual(texts(b.root), peer.texts());
    assert.equal(b.store.pendingApplies(b.scope).length, 0);
  });
}

for (const remove of [false, true]) {
  test(
    "a remote tombstone preserves an unacknowledged submitted edit after a later local " +
      (remove ? "deletion" : "save"),
    async (t) => {
      const { profile, peer } = workspace(t),
        b = profile("B");
      b.put("draft.md", "a");
      await settle(b);
      b.put("draft.md", "edit");
      const commit = peer.commit.bind(peer);
      peer.commit = async () => {
        throw new RemoteSyncError("offline");
      };
      assert.equal((await b.sync()).status, "offline");
      assert.equal(b.store.submissions(b.scope).length, 1);
      peer.commit = commit;
      if (remove) b.rm("draft.md");
      else b.put("draft.md", "ours");
      peer.edit([{ path: "draft.md", bytes: null }]);
      await b.restart();
      await settle(b);
      const local = texts(b.root);
      assert.equal(local["draft.md"], remove ? undefined : "ours");
      const preserved = Object.entries(local).filter(
        ([name, content]) => name !== "draft.md" && content === "edit",
      );
      assert.equal(preserved.length, 1);
      assert.deepEqual(local, peer.texts());
      assert.equal(b.store.submissions(b.scope).length, 0);
    },
  );
}

test("epoch reset recovers a staged child beside the ordinary file blocking its parent", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B");
  b.put("file", "original");
  await settle(b);
  peer.edit([
    { path: "file", bytes: null },
    { path: "file/new.md", bytes: bytes("staged remote") },
  ]);
  b.trashFails = true;
  assert.equal((await b.sync()).status, "needs-attention");
  assert.equal(b.read("file"), "original");
  assert.equal(b.store.pendingApplies(b.scope).length, 2);
  peer.epoch = randomUUID();
  peer.rows.clear();
  peer.head = 0n;
  b.trashFails = false;
  await b.restart();
  assert.equal((await b.sync()).reason, "recovery");
  const files = texts(b.root);
  assert.equal(files.file, "original");
  const copies = Object.entries(files).filter(
    ([name, content]) => name.includes("conflict") && content === "staged remote",
  );
  assert.equal(copies.length, 1);
  assert.ok(!copies[0]![0].includes("/"));
  assert.equal(b.store.pendingApplies(b.scope).length, 0);
  assert.deepEqual(peer.texts(), {});
});

test("a superseded interrupted ordinary publication cannot occupy the budget ahead of its replacement path", async (t) => {
  const { profile, peer } = workspace(t),
    b = profile("B", 6);
  b.put("old.md", "aa");
  await settle(b);
  peer.edit([{ path: "old.md", bytes: bytes("bbbb") }]);
  const prepare = b.store.prepareApply.bind(b.store);
  b.store.prepareApply = (...args) => {
    prepare(...args);
    throw new Error("interrupted before publication");
  };
  assert.equal((await b.sync()).status, "needs-attention");
  assert.equal(b.store.pendingApplies(b.scope).length, 1);
  assert.equal(b.store.snapshotBudget(b.scope).available, 0);
  await b.restart();
  peer.edit([
    { path: "old.md", bytes: null },
    { path: "moved.md", bytes: bytes("bbbb") },
  ]);
  peer.edit([{ path: "moved.md", bytes: bytes("newest") }]);
  peer.pageLimit = 1;
  await settle(b);
  assert.equal((await b.sync()).status, "synced");
  assert.deepEqual(texts(b.root), { "moved.md": "newest" });
  assert.equal(b.store.pendingApplies(b.scope).length, 0);
});

for (const mode of ["newname", "restore"] as const) {
  test("superseded staged child behind a case-alias ancestor: " + mode, async (t) => {
    const { profile, peer } = workspace(t),
      b = profile("B");
    b.put("d/FiLe", "source");
    await settle(b);
    peer.edit([
      { path: "d/FiLe", bytes: null },
      { path: "d/fIle/a.md", bytes: bytes("target") },
    ]);
    b.trashFails = true;
    assert.equal((await b.sync()).status, "needs-attention");
    assert.equal(b.read("d/FiLe"), "source");
    await b.restart();
    b.trashFails = false;
    peer.edit([
      { path: "d/fIle/a.md", bytes: null },
      { path: mode === "newname" ? "new.md" : "d/FiLe", bytes: bytes("newest") },
    ]);
    await settle(b);
    assert.equal((await b.sync()).status, "synced");
    assert.deepEqual(texts(b.root), peer.texts());
    assert.equal(b.store.pendingApplies(b.scope).length, 0);
  });
}

for (const mode of ["unsent", "before", "after", "saved", "missing", "changed"] as const) {
  test("fully caught-up staging relief preserves a frozen local submission: " + mode, async (t) => {
    const { profile, peer } = workspace(t),
      b = profile("B", 6);
    b.put("old.md", "old");
    await settle(b);
    b.put("old.md", "myedit");
    const commit = peer.commit.bind(peer),
      upload = peer.upload.bind(peer);
    if (mode === "unsent")
      peer.upload = async () => {
        throw new RemoteSyncError("offline");
      };
    else
      peer.commit = async (...args) => {
        if (mode === "after") await commit(...args);
        throw new RemoteSyncError("offline");
      };
    assert.equal((await b.sync()).status, "offline");
    peer.commit = commit;
    peer.upload = upload;
    if (mode === "saved") b.put("old.md", "later");
    if (mode === "missing") b.rm("old.md");
    peer.edit([{ path: mode === "changed" ? "old.md" : "their.md", bytes: bytes("new") }]);
    await b.restart();
    await settle(b);
    const result = await b.sync(),
      local = texts(b.root);
    assert.equal(b.store.submissions(b.scope).length, 0);
    if (mode === "changed") {
      assert.equal(result.reason, "staging");
      assert.equal(local["old.md"], "myedit");
    } else {
      assert.equal(local["their.md"], "new");
      if (mode === "saved" || mode === "missing") {
        assert.equal(result.reason, "conflict-copy");
        assert.ok(Object.values(local).includes("myedit"));
        assert.equal(local["old.md"], mode === "saved" ? "later" : undefined);
      } else {
        assert.equal(result.status, "synced");
        assert.equal(local["old.md"], "myedit");
      }
      assert.deepEqual(peer.texts(), local);
    }
  });
}

for (const [source, target] of [
  ["parent/child.md", "parent"],
  ["parent", "parent/child.md"],
] as const) {
  for (const mode of ["confirmed", "restart", "lost", "unconfirmed"] as const) {
    test("local path type replacement after " + mode + " deletion: " + source, async (t) => {
      const { profile, peer } = workspace(t),
        b = profile("B");
      b.put(source, "initial");
      await settle(b);
      if (mode === "lost")
        peer.afterCommit = () => {
          throw new RemoteSyncError("offline");
        };
      b.rm(source);
      if (mode !== "unconfirmed") {
        assert.equal((await b.sync()).status, mode === "lost" ? "offline" : "synced");
      }
      delete peer.afterCommit;
      if (mode === "restart" || mode === "lost") await b.restart();
      if (source.includes("/")) fs.rmdirSync(path.join(b.root, "parent"));
      b.put(target, "replacement");
      await settle(b);
      if (mode === "unconfirmed") {
        assert.equal((await b.sync()).reason, "local-review");
        assert.deepEqual(peer.texts(), { [source]: "initial" });
        assert.deepEqual(texts(b.root), { [target]: "replacement" });
      } else {
        assert.equal((await b.sync()).status, "synced");
        assert.deepEqual(peer.texts(), { [target]: "replacement" });
        assert.deepEqual(texts(b.root), peer.texts());
      }
    });
  }
}
