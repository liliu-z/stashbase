import '../__tests__/isolated-home.ts';
import { mountFileOperationReceipts } from './file-mutations.ts';
import { withWindowContext } from '../http.ts';
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import express from "express";
import { fromMarkdown } from "mdast-util-from-markdown";

import { clearCurrentFolder, removeRecentAsync, openProjectFolder, runWithWindowId } from "../folder.ts";
import { clearRecord, hasFailed, markFailed } from '../conversion-status.ts';
import { AUDIO_COMPLETE_MARKER } from '../audio-transcription.ts';
import { deleteDerivedForSource, derivedNoteFor, registerDerivedSource } from '../derived-store.ts';
import { mount as mountFiles } from "./files.ts";
import { mount as mountFolders } from "./folders.ts";

async function listen(app: express.Express): Promise<{ origin: string; close(): Promise<void> }> {
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('a companion move preserves unreadable sources and external replacements during rollback', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-companion-move-'));
  await openProjectFolder(root);
  const app = express();
  app.use(express.json());
  mountFiles(app);
  const server = await listen(app);
  t.after(async () => {
    await server.close();
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const renamePage = () => fetch(`${server.origin}/api/files/page.html?folder=${encodeURIComponent(root)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ new_name: 'moved.html' }),
  });
  const page = path.join(root, 'page.html');
  const moved = path.join(root, 'moved.html');
  const movedAssets = path.join(root, 'moved_files');
  const index = path.join(root, 'index.md');
  const html = '<img src="page_files/image.png">';
  const legacy = Buffer.from(`<meta charset="windows-1252">${html} \x80`, 'latin1');
  fs.mkdirSync(path.join(root, 'page_files'));
  fs.writeFileSync(page, legacy);
  const refused = await renamePage();
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { code: string }).code, 'COMPANION_LINKS_UNREADABLE');
  assert.deepEqual(fs.readFileSync(page), legacy);

  fs.writeFileSync(page, html);
  fs.writeFileSync(index, '[page](page.html)');
  const rename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    await rename(from, to);
    if (path.basename(String(from)) !== 'page.html' || path.basename(String(to)) !== 'moved.html') return;
    await rename(moved, path.join(root, 'external-backup.html'));
    await rename(movedAssets, path.join(root, 'external-backup-assets'));
    fs.writeFileSync(moved, 'external replacement');
    fs.mkdirSync(movedAssets);
    fs.writeFileSync(path.join(movedAssets, 'external.png'), 'new asset');
    fs.writeFileSync(index, 'new edit');
  });
  const partial = await renamePage();
  assert.equal(partial.status, 500);
  assert.equal((await partial.json() as { code: string }).code, 'FILE_MOVE_PARTIAL');
  assert.equal(fs.existsSync(page), false);
  assert.equal(fs.readFileSync(moved, 'utf8'), 'external replacement');
  assert.equal(fs.readFileSync(path.join(movedAssets, 'external.png'), 'utf8'), 'new asset');
  assert.equal(fs.readFileSync(index, 'utf8'), 'new edit');
});

test("entry mutations honor an explicit folder that names the active folder and refuse any other", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-entry-mutations-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-entry-other-"));
  fs.writeFileSync(path.join(root, "keep.md"), "# Keep\n", "utf8");
  await openProjectFolder(root);

  const app = express();
  app.use(express.json());
  mountFiles(app);
  mountFolders(app);
  const server = await listen(app);
  const explicit = `?folder=${encodeURIComponent(root)}`;
  const foreign = `?folder=${encodeURIComponent(other)}`;
  const json = { "content-type": "application/json" };

  try {
    const created = await fetch(`${server.origin}/api/files${explicit}`, {
      body: JSON.stringify({ dir: "", name: "Plan" }),
      headers: json,
      method: "POST",
    });
    assert.equal(created.status, 200);
    assert.equal(((await created.json()) as { name: string }).name, "Plan.md");
    assert.ok(fs.existsSync(path.join(root, "Plan.md")));

    const folder = await fetch(`${server.origin}/api/folders${explicit}`, {
      body: JSON.stringify({ path: "drafts" }),
      headers: json,
      method: "POST",
    });
    assert.equal(folder.status, 200);
    assert.ok(fs.statSync(path.join(root, "drafts")).isDirectory());

    for (const request of [
      { method: "POST", path: `/api/files${foreign}`, body: { name: "Foreign" } },
      { method: "POST", path: `/api/folders${foreign}`, body: { path: "foreign" } },
      { method: "PATCH", path: `/api/files/keep.md${foreign}`, body: { new_name: "Moved" } },
      { method: "DELETE", path: `/api/files/keep.md${foreign}` },
      { method: "PATCH", path: `/api/folders/drafts${foreign}`, body: { new_name: "moved" } },
      { method: "DELETE", path: `/api/folders/drafts${foreign}` },
    ]) {
      const refused = await fetch(`${server.origin}${request.path}`, {
        body: request.body ? JSON.stringify(request.body) : undefined,
        headers: json,
        method: request.method,
      });
      assert.equal(refused.status, 409, `${request.method} ${request.path}`);
      assert.equal(((await refused.json()) as { code: string }).code, "FOLDER_CHANGED");
    }
    assert.ok(fs.existsSync(path.join(root, "keep.md")));
    assert.ok(fs.existsSync(path.join(root, "drafts")));
    assert.equal(fs.existsSync(path.join(root, "Foreign.md")), false);
    assert.equal(fs.existsSync(path.join(other, "Foreign.md")), false);

  } finally {
    await server.close();
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(other, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a file moves under its own name into an existing folder and back to the root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-entry-move-"));
  fs.mkdirSync(path.join(root, "drafts"));
  fs.mkdirSync(path.join(root, "archive"));
  fs.writeFileSync(path.join(root, "plan.md"), "# Plan\n", "utf8");
  fs.writeFileSync(path.join(root, "index.md"), "See [plan](plan.md).\n", "utf8");
  const legacy = Buffer.from('<a href="plan.md">Caf\xe9</a>', 'latin1');
  fs.writeFileSync(path.join(root, 'legacy.htm'), legacy);
  fs.writeFileSync(path.join(root, "archive", "plan.md"), "# Old plan\n", "utf8");
  await openProjectFolder(root);

  const app = express();
  app.use(express.json());
  mountFiles(app);
  const server = await listen(app);
  const query = `?folder=${encodeURIComponent(root)}`;
  const move = (entry: string, dir: string) =>
    fetch(`${server.origin}/api/files/${entry}${query}`, {
      body: JSON.stringify({ dir }),
      headers: { "content-type": "application/json" },
      method: "PATCH",
    });

  try {
    const moved = await move("plan.md", "drafts");
    assert.equal(moved.status, 200);
    const result = await moved.json() as { name: string; linksSkipped?: string[] };
    assert.equal(result.name, "drafts/plan.md");
    assert.deepEqual(result.linksSkipped, ['legacy.htm']);
    assert.deepEqual(fs.readFileSync(path.join(root, 'legacy.htm')), legacy);
    assert.equal(fs.readFileSync(path.join(root, "drafts", "plan.md"), "utf8"), "# Plan\n");
    assert.equal(fs.existsSync(path.join(root, "plan.md")), false);
    // Links elsewhere follow the file, as they do for a rename.
    assert.equal(fs.readFileSync(path.join(root, "index.md"), "utf8"), "See [plan](drafts/plan.md).\n");

    // A name already taken in the destination refuses and leaves both files.
    const taken = await move("drafts/plan.md", "archive");
    assert.equal(taken.status, 409);
    assert.equal(fs.readFileSync(path.join(root, "archive", "plan.md"), "utf8"), "# Old plan\n");
    assert.ok(fs.existsSync(path.join(root, "drafts", "plan.md")));

    // A destination that is gone, or that is not a folder, is never created.
    assert.equal((await move("drafts/plan.md", "gone")).status, 404);
    assert.equal(fs.existsSync(path.join(root, "gone")), false);
    assert.equal((await move("drafts/plan.md", "index.md")).status, 404);
    assert.equal((await move("drafts/plan.md", "../elsewhere")).status, 400);

    const back = await move("drafts/plan.md", "");
    assert.equal(back.status, 200);
    assert.equal(((await back.json()) as { name: string }).name, "plan.md");
    assert.ok(fs.existsSync(path.join(root, "plan.md")));
    // A selected existing directory is an exact identity, not a name to trim.
    fs.mkdirSync(path.join(root, " drafts"));
    const spaced = await move("plan.md", " drafts");
    assert.equal(spaced.status, 200);
    assert.equal(((await spaced.json()) as { name: string }).name, " drafts/plan.md");
    assert.ok(fs.existsSync(path.join(root, " drafts", "plan.md")));
    assert.equal(fs.existsSync(path.join(root, "drafts", "plan.md")), false);
  } finally {
    await server.close();
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('moving a brief keeps its citations on the original quote even when the destination has another quote.md', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-citations-'));
  fs.mkdirSync(path.join(root, 'drafts'));
  fs.mkdirSync(path.join(root, 'archive'));
  fs.writeFileSync(path.join(root, 'drafts/quote.md'), 'Approved: 1,200');
  fs.writeFileSync(path.join(root, 'archive/quote.md'), 'Older: 700');
  fs.writeFileSync(path.join(root, 'drafts/brief.md'), [
    '[Inline](quote.md#pricing)',
    '[Wrapped](',
    '  quote.md#pricing',
    ')',
    '[First][evidence] and [second][evidence].',
    '',
    '[evidence]: <quote.md#pricing> "Approved quote"',
  ].join('\n'));
  await openProjectFolder(root);
  const app = express();
  app.use(express.json());
  mountFiles(app);
  const server = await listen(app);
  t.after(async () => {
    await server.close();
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const moved = await fetch(`${server.origin}/api/files/drafts/brief.md?folder=${encodeURIComponent(root)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dir: 'archive' }),
  });
  assert.equal(moved.status, 200);
  const brief = pathToFileURL(path.join(root, 'archive/brief.md'));
  const [paragraph, definition] = fromMarkdown(fs.readFileSync(brief, 'utf8')).children;
  assert.equal(paragraph.type, 'paragraph');
  assert.equal(definition.type, 'definition');
  const links = paragraph.children.filter(node => node.type === 'link' || node.type === 'linkReference');
  assert.equal(links.length, 4);
  for (const link of links) {
    if (link.type === 'linkReference') assert.equal(link.identifier, definition.identifier);
    const target: URL = new URL(link.type === 'link' ? link.url : definition.url, brief);
    assert.equal(fs.readFileSync(target, 'utf8'), 'Approved: 1,200');
    assert.equal(target.hash, '#pricing');
  }
  assert.equal((await moved.json() as { linksUpdated: number }).linksUpdated, 3);
});

test("a folder moves with everything inside it, never into itself, and its links follow", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stashbase-folder-move-"));
  fs.mkdirSync(path.join(root, "drafts", "chapter"), { recursive: true });
  fs.mkdirSync(path.join(root, "archive", "drafts"), { recursive: true });
  fs.mkdirSync(path.join(root, "book"));
  fs.writeFileSync(path.join(root, "index.md"), "See [one](drafts/chapter/one.md).\n", "utf8");
  fs.writeFileSync(path.join(root, "drafts", "chapter", "one.md"), "Back to [index](../../index.md).\n", "utf8");
  await openProjectFolder(root);

  const app = express();
  app.use(express.json());
  mountFolders(app);
  const server = await listen(app);
  const query = `?folder=${encodeURIComponent(root)}`;
  const move = (entry: string, dir: string) =>
    fetch(`${server.origin}/api/folders/${entry}${query}`, {
      body: JSON.stringify({ dir }),
      headers: { "content-type": "application/json" },
      method: "PATCH",
    });

  try {
    assert.equal((await move("drafts", "drafts")).status, 400);
    assert.equal((await move("drafts", "drafts/chapter")).status, 400);
    // The destination already holds a folder by that name.
    assert.equal((await move("drafts", "archive")).status, 409);
    assert.equal((await move("drafts", "gone")).status, 404);
    assert.ok(fs.existsSync(path.join(root, "drafts", "chapter", "one.md")));

    const moved = await move("drafts", "book");
    assert.equal(moved.status, 200);
    assert.equal(((await moved.json()) as { path: string }).path, "book/drafts");
    assert.equal(fs.existsSync(path.join(root, "drafts")), false);
    assert.equal(
      fs.readFileSync(path.join(root, "index.md"), "utf8"),
      "See [one](book/drafts/chapter/one.md).\n",
    );
    // A link out of the moved folder is one level deeper now.
    assert.equal(
      fs.readFileSync(path.join(root, "book", "drafts", "chapter", "one.md"), "utf8"),
      "Back to [index](../../../index.md).\n",
    );

    const back = await move("book/drafts", "");
    assert.equal(back.status, 200);
    assert.equal(((await back.json()) as { path: string }).path, "drafts");
    assert.equal(fs.readFileSync(path.join(root, "index.md"), "utf8"), "See [one](drafts/chapter/one.md).\n");

    // On-demand audio transcripts under a renamed folder are migrated rather than destroyed,
    // and stale failed/cancelled records under the old folder prefix are cleared.
    const wavOld = path.join(root, "drafts", "chapter", "call.wav");
    const wavFailedOld = path.join(root, "drafts", "chapter", "failed.wav");
    fs.writeFileSync(wavOld, "RIFFwav");
    fs.writeFileSync(wavFailedOld, "RIFFbad");
    markFailed(wavFailedOld, "Old corrupt audio");
    registerDerivedSource(wavOld);
    const oldNote = derivedNoteFor(wavOld);
    fs.mkdirSync(path.dirname(oldNote), { recursive: true });
    fs.writeFileSync(oldNote, `[00:02] Folder rename beacon\n\n${AUDIO_COMPLETE_MARKER}`);
    const renamedFolder = await move("drafts", "book");
    assert.equal(renamedFolder.status, 200);
    const wavNew = path.join(root, "book", "drafts", "chapter", "call.wav");
    assert.equal(fs.existsSync(oldNote), false);
    assert.match(fs.readFileSync(derivedNoteFor(wavNew), "utf8"), /Folder rename beacon/);
    assert.equal(hasFailed(wavFailedOld), false);
    deleteDerivedForSource(wavNew);
  } finally {
    await server.close();
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('protected folder aliases refuse mutations before cleaning up source state', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-folder-protection-')));
  fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(root, 'drafts'));
  fs.mkdirSync(path.join(root, 'archive'));
  fs.writeFileSync(path.join(root, '.git', 'hooks', 'source.pdf'), 'source bytes');
  fs.symlinkSync(path.join(root, '.git'), path.join(root, 'metadata'), 'junction');
  await openProjectFolder(root);
  const source = path.join(root, 'metadata', 'hooks', 'source.pdf');
  registerDerivedSource(source);
  fs.writeFileSync(derivedNoteFor(source), 'retained projection');
  markFailed(source, 'retained failure');
  const app = express();
  app.use(express.json());
  mountFolders(app);
  const server = await listen(app);
  const query = `?folder=${encodeURIComponent(root)}`;
  try {
    for (const request of [
      { method: 'PATCH', entry: 'metadata/hooks', body: { dir: 'archive' } },
      { method: 'PATCH', entry: 'drafts', body: { dir: 'metadata' } },
      { method: 'DELETE', entry: 'metadata/hooks' },
      { method: 'DELETE', entry: 'metadata/missing' },
      { method: 'DELETE', entry: '.git/hooks' },
    ]) {
      const response = await fetch(`${server.origin}/api/folders/${request.entry}${query}`, {
        method: request.method,
        headers: { 'content-type': 'application/json' },
        body: request.body ? JSON.stringify(request.body) : undefined,
      });
      assert.equal(response.status, 400, `${request.method} ${request.entry}`);
      assert.equal(((await response.json()) as { code: string }).code, 'INVALID_FILE_WRITE');
    }
    assert.equal(fs.readFileSync(source, 'utf8'), 'source bytes');
    assert.equal(fs.readFileSync(derivedNoteFor(source), 'utf8'), 'retained projection');
    assert.equal(hasFailed(source), true);
    assert.deepEqual(fs.readdirSync(path.join(root, 'archive')), []);
    assert.ok(fs.statSync(path.join(root, 'drafts')).isDirectory());

    for (const alreadyGone of [false, true]) {
      const response = await fetch(`${server.origin}/api/folders/drafts${query}`, { method: 'DELETE' });
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { alreadyGone: boolean }).alreadyGone, alreadyGone);
    }
  } finally {
    await server.close();
    clearRecord(source);
    deleteDerivedForSource(source);
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('deleting a folder with a file open in another program deletes nothing', {
  skip: process.platform === 'win32' ? false : 'only Windows refuses to delete an open file',
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-delete-open-'));
  fs.mkdirSync(path.join(root, 'drafts', 'chapters'), { recursive: true });
  for (const name of ['a.md', 'chapters/open.md', 'paper.pdf', 'z.md']) {
    fs.writeFileSync(path.join(root, 'drafts', name), name);
  }
  await openProjectFolder(root);
  const source = path.join(root, 'drafts', 'paper.pdf');
  registerDerivedSource(source);
  fs.writeFileSync(derivedNoteFor(source), 'retained projection');
  const app = express();
  app.use(express.json());
  mountFolders(app);
  const server = await listen(app);
  const remove = () => fetch(
    `${server.origin}/api/folders/drafts?folder=${encodeURIComponent(root)}`,
    { method: 'DELETE' },
  );
  // libuv's UV_FS_O_EXLOCK opens without sharing, the way Word holds a document.
  const held = fs.openSync(path.join(root, 'drafts', 'chapters', 'open.md'), fs.constants.O_RDWR | 0x10000000);
  let closed = false;
  try {
    const refused = await remove();
    assert.deepEqual(fs.readdirSync(path.join(root, 'drafts')).sort(), ['a.md', 'chapters', 'paper.pdf', 'z.md']);
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { code: string }).code, 'FILE_IN_USE');
    assert.equal(fs.readFileSync(derivedNoteFor(source), 'utf8'), 'retained projection');

    fs.closeSync(held);
    closed = true;
    assert.equal((await remove()).status, 200);
    assert.equal(fs.existsSync(path.join(root, 'drafts')), false);
  } finally {
    if (!closed) fs.closeSync(held);
    await server.close();
    deleteDerivedForSource(source);
    clearCurrentFolder();
    await removeRecentAsync(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a lost rename response can be confirmed without repeating its filesystem write', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-file-receipt-'));
  fs.writeFileSync(path.join(root, 'source.bin'), 'original bytes');
  await openProjectFolder(root);
  const app = express();
  app.use(express.json());
  app.use(withWindowContext);
  mountFileOperationReceipts(app);
  app.use((req, res, next) => {
    if (req.headers['x-lose-response']) {
      const json = res.json.bind(res);
      res.json = body => { res.destroy(); return json(body); };
    }
    next();
  });
  mountFiles(app);
  const server = await listen(app);
  const query = `?folder=${encodeURIComponent(root)}`;
  const operation = `${server.origin}/api/files/source.bin${query}&operationId=rename-once`;
  try {
    await assert.rejects(fetch(operation, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-lose-response': 'true' }, body: JSON.stringify({ new_name: 'target.bin' }) }));
    let receipt: Response | null = null;
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await fetch(`${server.origin}/api/file-operations/rename-once${query}`);
      if (response.status === 200) {
        receipt = response;
        break;
      }
      assert.equal(response.status, 202, 'the operation remains in progress until its result is recorded');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(receipt, 'the route eventually records the lost response');
    assert.equal(fs.existsSync(path.join(root, 'source.bin')), false);
    assert.equal(fs.readFileSync(path.join(root, 'target.bin'), 'utf8'), 'original bytes');
    assert.equal(receipt.status, 200);
    assert.equal(((await receipt.json()) as { body: { name: string } }).body.name, 'target.bin');
    // A replay cannot rename a newly created source at the original path.
    fs.writeFileSync(path.join(root, 'source.bin'), 'newer file');
    const replay = await fetch(operation, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ new_name: 'target.bin' }) });
    assert.equal(replay.status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'source.bin'), 'utf8'), 'newer file');
    await runWithWindowId('another-window', () => openProjectFolder(root));
    const foreign = await fetch(`${server.origin}/api/file-operations/rename-once${query}`, { headers: { 'x-stashbase-window-id': 'another-window' } });
    assert.equal(foreign.status, 404);
    const changed = await fetch(operation, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ new_name: 'different.bin' }) });
    assert.equal(changed.status, 409);
  } finally {
    await server.close(); clearCurrentFolder(); clearCurrentFolder('another-window'); await removeRecentAsync(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
