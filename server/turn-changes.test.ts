import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { agentServerEventSchema } from '../shared/protocols/websocket/agent-session.ts';
import { filesystemPath } from './filesystem-path.ts';
import { textVersion } from './text-file-transaction.ts';
import {
  beginTurnBaseline,
  finishTurn,
  forgetFolderTurnChanges,
  trackAgentTurns,
  turnChangeBefore,
} from './turn-changes.ts';

function tempFolder(t: test.TestContext): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-turn-changes-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder.replace(/\\/g, '/');
}

function write(folder: string, rel: string, content: string): string {
  const abs = path.join(folder, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return filesystemPath.join(folder, rel);
}

test('a turn records the Markdown it created, edited and deleted, however it was written', async (t) => {
  const folder = tempFolder(t);
  const edited = write(folder, 'Drafts/Essay.md', '# Essay\n\nFirst.\nSecond.\n');
  const deleted = write(folder, 'Old.md', 'gone\n');
  write(folder, 'notes.txt', 'plain\n');
  write(folder, 'Drafts/.Paper.pdf.md', 'derived\n');
  write(folder, 'Huge.md', 'x'.repeat(1024 * 1024 + 1));

  const baseline = await beginTurnBaseline(folder);
  // Plain writes, the way a shell command changes files: no tool names them.
  fs.writeFileSync(edited, '# Essay\n\nFirst, revised.\nSecond.\nThird.\n');
  fs.rmSync(deleted);
  const created = write(folder, 'New.md', 'fresh\n');
  write(folder, 'notes.txt', 'changed\n');
  write(folder, 'Drafts/.Paper.pdf.md', 'derived, changed\n');
  write(folder, 'Huge.md', 'y'.repeat(1024 * 1024 + 1));

  const turn = await finishTurn(baseline);
  assert.ok(turn);
  assert.deepEqual(turn.files, [
    { path: edited, change: 'edited', additions: 2, deletions: 1 },
    { path: created, change: 'created', additions: 1, deletions: 0 },
    { path: deleted, change: 'deleted', additions: 0, deletions: 1 },
  ].sort((a, b) => (a.path < b.path ? -1 : 1)), 'text files, hidden derived notes and oversized files are not reviewable');

  assert.deepEqual(turnChangeBefore(folder, turn.turnId, edited), {
    change: 'edited',
    before: '# Essay\n\nFirst.\nSecond.\n',
    afterVersion: textVersion(fs.readFileSync(edited)),
  });
  assert.equal(turnChangeBefore(folder, turn.turnId, created)?.before, '');
  assert.equal(turnChangeBefore(folder, turn.turnId, deleted), null, 'a deleted file has nothing to open');
  assert.deepEqual(
    turnChangeBefore(folder, turn.turnId, edited),
    turnChangeBefore(folder, turn.turnId, edited),
    'reading does not consume the record',
  );
  assert.equal(turnChangeBefore(path.join(folder, 'Drafts'), turn.turnId, edited), null, 'a turn answers only its own folder');
});

test('a turn that changed nothing records nothing, even right after a same-size rewrite', async (t) => {
  const folder = tempFolder(t);
  const file = write(folder, 'Note.md', 'aaaa\n');
  assert.equal(await finishTurn(await beginTurnBaseline(folder)), null);

  // Same size and, as a coarse filesystem would store it, the same mtime: only
  // the content tells the two apart, so a fresh file must not be trusted from
  // cache.
  const second = Math.floor(Date.now() / 1000);
  fs.utimesSync(file, second, second);
  const baseline = await beginTurnBaseline(folder);
  fs.writeFileSync(file, 'bbbb\n');
  fs.utimesSync(file, second, second);
  const turn = await finishTurn(baseline);
  assert.deepEqual(turn?.files.map((entry) => entry.change), ['edited']);
});

test('recorded turns are bounded per folder, expire, and leave with their folder', async (t) => {
  const folder = tempFolder(t);
  const nested = `${folder}/Nested`;
  const file = write(folder, 'Count.md', '0\n');
  const kept = write(folder, 'Nested/Kept.md', 'kept\n');
  const start = 1_700_000_000_000;
  const turns: string[] = [];
  for (let index = 1; index <= 21; index++) {
    const baseline = await beginTurnBaseline(folder);
    fs.writeFileSync(file, `${index}\n`);
    if (index === 21) fs.writeFileSync(kept, 'kept, edited\n');
    turns.push((await finishTurn(baseline, () => start + index))!.turnId);
  }
  const now = () => start + 100;
  assert.equal(turnChangeBefore(folder, turns[0], file, now), null, 'the oldest turn past twenty is released');
  assert.equal(turnChangeBefore(folder, turns[1], file, now)?.before, '1\n');

  forgetFolderTurnChanges(folder, [nested]);
  assert.equal(turnChangeBefore(folder, turns[20], file, now), null);
  assert.equal(turnChangeBefore(folder, turns[20], kept, now)?.before, 'kept\n', 'a retained nested project keeps its own');
  assert.equal(
    turnChangeBefore(folder, turns[20], kept, () => start + 21 + 6 * 60 * 60 * 1000),
    null,
    'an unreviewed turn expires',
  );
});

/** A socket the way `ws` presents one to an adapter: an emitter with `send`. */
function fakeSocket() {
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    sent: [] as string[],
    send(data: string) { ws.sent.push(data); },
  });
  return ws;
}

async function until<T>(read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

test('a prompt reaches the runtime only after the baseline exists, and the turn reports what it changed', async (t) => {
  const folder = tempFolder(t);
  const file = write(folder, 'Draft.md', 'before the turn\n');
  const ws = fakeSocket();
  trackAgentTurns(ws as never, folder);
  const delivered: string[] = [];
  ws.on('message', (raw: Buffer | string) => {
    const text = String(raw);
    delivered.push(text);
    // The runtime acts on the prompt the moment it sees it.
    if (text.includes('"prompt"')) fs.writeFileSync(file, 'written by the agent\n');
  });

  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'revise' })));
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'steer', id: 's', text: 'also' })));
  ws.emit('message', Buffer.from('not json'));
  assert.equal(delivered.length, 0, 'held until the capture settles');
  await until(() => (delivered.length === 3 ? true : undefined));
  assert.deepEqual(delivered.map((text) => text.slice(0, 12)), ['{"t":"prompt', '{"t":"steer"', 'not json'], 'arrival order is kept');

  ws.emit('message', Buffer.from(JSON.stringify({ t: 'interrupt' })));
  assert.equal(delivered.length, 4, 'with no capture in flight a message passes straight through');

  ws.send(JSON.stringify({ t: 'turn-start' }));
  ws.send(JSON.stringify({ t: 'turn-end', isError: false }));
  const report = agentServerEventSchema.parse(JSON.parse(await until(() => ws.sent[2])));
  assert.ok(report.t === 'turn-changes');
  assert.deepEqual(report.files, [{ path: file.replace(/\\/g, '/'), change: 'edited', additions: 1, deletions: 1 }]);
  assert.equal(turnChangeBefore(folder, report.turnId, report.files[0].path)?.before, 'before the turn\n');

  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'look only' })));
  await until(() => (delivered.length === 5 ? true : undefined));
  ws.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(ws.sent.length, 4, 'a turn that changed nothing sends nothing');
});

test('a failed capture still delivers the prompt and leaves the turn untracked', async (t) => {
  const folder = tempFolder(t);
  write(folder, 'Draft.md', 'text\n');
  const ws = fakeSocket();
  trackAgentTurns(ws as never, folder);
  const delivered: string[] = [];
  ws.on('message', (raw: Buffer) => delivered.push(String(raw)));
  t.mock.method(filesystemPath, 'join', () => { throw new Error('scan failed'); });

  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'go' })));
  await until(() => (delivered.length === 1 ? true : undefined));
  ws.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(ws.sent.length, 1);
});

test('a prompt the runtime refused does not credit the edits after it to the next turn', async (t) => {
  const folder = tempFolder(t);
  const file = write(folder, 'Draft.md', 'original\n');
  const ws = fakeSocket();
  trackAgentTurns(ws as never, folder);
  const delivered: string[] = [];
  ws.on('message', (raw: Buffer) => delivered.push(String(raw)));

  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: '' })));
  await until(() => (delivered.length === 1 ? true : undefined));
  fs.writeFileSync(file, 'the reader edited this between prompts\n');

  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'revise' })));
  await until(() => (delivered.length === 2 ? true : undefined));
  ws.send(JSON.stringify({ t: 'turn-start' }));
  ws.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(ws.sent.length, 2, 'the refused prompt\'s baseline was replaced, so nothing changed during the turn');
});

test('a slow baseline scan times out, delivers the prompt promptly, and leaves the turn untracked', async (t) => {
  const folder = tempFolder(t);
  write(folder, 'Draft.md', 'text\n');
  let releaseReaddir!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseReaddir = resolve; });
  const originalReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof fs.promises.readdir>) => {
    await blocked;
    return (originalReaddir as (...a: unknown[]) => Promise<unknown>).apply(fs.promises, args);
  });

  const ws = fakeSocket();
  trackAgentTurns(ws as never, folder, { baselineTimeoutMs: 40 });
  const delivered: string[] = [];
  ws.on('message', (raw: Buffer) => delivered.push(String(raw)));

  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'hello' })));
  await until(() => (delivered.length === 1 ? true : undefined));
  assert.equal(JSON.parse(delivered[0]!).t, 'prompt');

  releaseReaddir();
  ws.send(JSON.stringify({ t: 'turn-start' }));
  ws.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Timed-out baseline leaves turn untracked (no turn-changes event).
  assert.equal(ws.sent.filter((raw) => JSON.parse(raw).t === 'turn-changes').length, 0);
});

test('a baseline that ran out of time leaves its reads for the next prompt', async (t) => {
  const folder = tempFolder(t);
  const settled = new Date(Date.now() - 60_000);
  for (let index = 0; index < 6; index++) {
    const file = write(folder, `Note ${index}.md`, `note ${index}\n`);
    fs.utimesSync(file, settled, settled);
  }
  const capture = new AbortController();
  let opened = 0;
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) => {
    if (++opened === 4) capture.abort();
    return open(...args);
  });
  await assert.rejects(beginTurnBaseline(folder, capture.signal));

  opened = 0;
  const baseline = await beginTurnBaseline(folder);
  assert.equal(opened, 2, 'only the files the first scan never reached are read');
  assert.equal(baseline.scan.files.size, 6);

  const edited = write(folder, 'Note 0.md', 'changed after the first scan read it\n');
  assert.deepEqual((await finishTurn(baseline))?.files, [
    { path: edited, change: 'edited', additions: 1, deletions: 1 },
  ]);
});

test('interrupt during a pending baseline cancels the queued prompt before it reaches the runtime', async (t) => {
  const folder = tempFolder(t);
  write(folder, 'Draft.md', 'text\n');
  let releaseReaddir!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseReaddir = resolve; });
  const originalReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof fs.promises.readdir>) => {
    await blocked;
    return (originalReaddir as (...a: unknown[]) => Promise<unknown>).apply(fs.promises, args);
  });

  const ws = fakeSocket();
  trackAgentTurns(ws as never, folder, { baselineTimeoutMs: 5_000 });
  const delivered: string[] = [];
  ws.on('message', (raw: Buffer) => delivered.push(String(raw)));

  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'do not run' })));
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'set-model', model: 'sonnet' })));
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'interrupt' })));

  // Non-prompt control messages pass through, cancelled prompt is dropped, and turn settles immediately.
  assert.deepEqual(delivered.map((raw) => JSON.parse(raw).t), ['set-model']);
  assert.deepEqual(ws.sent.map((raw) => JSON.parse(raw)), [{ t: 'turn-end', isError: false }]);

  // Even after the slow scan eventually resolves, the cancelled prompt must never reach the runtime.
  releaseReaddir();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(delivered.map((raw) => JSON.parse(raw).t), ['set-model']);
});

test('a directory read error during finishTurn marks the scan incomplete instead of falsely reporting files deleted', async (t) => {
  const folder = tempFolder(t);
  const edited = write(folder, 'Root.md', 'before\n');
  const inSub = write(folder, 'Sub/Keep.md', 'still on disk\n');
  const baseline = await beginTurnBaseline(folder);

  fs.writeFileSync(edited, 'after\n');
  const originalReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (target: fs.PathLike, options?: unknown) => {
    if (String(target).replace(/\\/g, '/').endsWith('/Sub')) {
      throw Object.assign(new Error('I/O error'), { code: 'EIO' });
    }
    return (originalReaddir as (...a: unknown[]) => Promise<unknown>).call(fs.promises, target, options);
  });

  const turn = await finishTurn(baseline);
  assert.ok(turn);
  assert.equal(turn.incomplete, true);
  assert.deepEqual(
    turn.files.map((entry) => ({ path: entry.path, change: entry.change })),
    [{ path: edited, change: 'edited' }],
    'Sub/Keep.md must not be reported as deleted when Sub failed to read',
  );
  assert.equal(turn.files.some((entry) => entry.path === inSub), false);
});

test('a temporarily missing project root (ENOENT) neither reports files deleted nor causes later false creations', async (t) => {
  const folder = tempFolder(t);
  write(folder, 'One.md', 'one\n');
  write(folder, 'Two.md', 'two\n');
  const baseline = await beginTurnBaseline(folder);

  let rootOffline = true;
  const originalReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (target: fs.PathLike, options?: unknown) => {
    if (rootOffline && String(target) === folder) {
      throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' });
    }
    return (originalReaddir as (...a: unknown[]) => Promise<unknown>).call(fs.promises, target, options);
  });

  // While the project root is temporarily unreachable, files are NOT reported as deleted.
  const duringOutage = await finishTurn(baseline);
  assert.equal(duringOutage, null);

  // Once the root returns, a subsequent turn does NOT falsely report existing files as created.
  rootOffline = false;
  const recoveredBaseline = await beginTurnBaseline(folder);
  const afterRecovery = await finishTurn(recoveredBaseline);
  assert.equal(afterRecovery, null);
});

test('trackAgentTurns forwards created root AGENTS.md and telemetryTurnId to onTurnChanges', async (t) => {
  const folder = tempFolder(t);
  const ws = fakeSocket();
  const observed: Array<{ files: Array<{ path: string; change: string }>; turnId?: string }> = [];
  trackAgentTurns(ws as never, folder, {
    onTurnChanges: (changes, turnId) => {
      observed.push({
        files: changes.files.map((entry) => ({ path: entry.path, change: entry.change })),
        ...(turnId ? { turnId } : {}),
      });
    },
  });
  const delivered: string[] = [];
  ws.on('message', (raw: Buffer) => delivered.push(String(raw)));

  const telemetryTurnId = '11111111-2222-4333-8444-555555555555';
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'set up this project', telemetryTurnId })));
  await until(() => (delivered.length === 1 ? true : undefined));
  ws.send(JSON.stringify({ t: 'turn-start' }));
  const agentsPath = write(folder, 'AGENTS.md', '# Project\n');
  ws.send(JSON.stringify({ t: 'turn-end', isError: false }));

  await until(() => (observed.length === 1 ? true : undefined));
  assert.deepEqual(observed[0], {
    files: [{ path: agentsPath, change: 'created' }],
    turnId: telemetryTurnId,
  });
  const wireReport = agentServerEventSchema.parse(
    JSON.parse(await until(() => ws.sent.find((raw) => raw.includes('"turn-changes"')))),
  );
  assert.equal(wireReport.t, 'turn-changes');
  assert.equal(wireReport.promptTurnId, telemetryTurnId);
});

function parseTurnChanges(ws: { sent: string[] }) {
  return ws.sent
    .map((raw) => JSON.parse(raw) as { t?: string; turnId?: string; files?: Array<{ path: string; change: string; additions: number; deletions: number }> })
    .filter((event) => event.t === 'turn-changes');
}

test('overlapping chats in the same folder do not attribute one chat’s named edit to a read-only chat (either finish order)', async (t) => {
  for (const finishOrder of ['editor-first', 'reader-first'] as const) {
    const folder = tempFolder(t);
    const file = write(folder, 'workflows/user-activity.md', 'line 1\n');
    const editor = fakeSocket();
    const reader = fakeSocket();
    trackAgentTurns(editor as never, folder);
    trackAgentTurns(reader as never, folder);

    const editorDelivered: string[] = [];
    const readerDelivered: string[] = [];
    editor.on('message', (raw: Buffer) => editorDelivered.push(String(raw)));
    reader.on('message', (raw: Buffer) => readerDelivered.push(String(raw)));

    editor.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'update workflow' })));
    reader.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'explain workflow' })));
    await until(() => (editorDelivered.length === 1 && readerDelivered.length === 1 ? true : undefined));

    editor.send(JSON.stringify({ t: 'turn-start' }));
    reader.send(JSON.stringify({ t: 'turn-start' }));

    // Reader only reads; editor modifies workflows/user-activity.md.
    reader.send(JSON.stringify({ t: 'tool', id: 'r1', name: 'Read', input: { file_path: file } }));
    editor.send(JSON.stringify({ t: 'tool', id: 'e1', name: 'Edit', input: { file_path: 'workflows/user-activity.md' } }));
    fs.writeFileSync(file, 'line 1\nline 2\n');

    if (finishOrder === 'editor-first') {
      editor.send(JSON.stringify({ t: 'turn-end', isError: false }));
      await until(() => (parseTurnChanges(editor).length === 1 ? true : undefined));
      reader.send(JSON.stringify({ t: 'turn-end', isError: false }));
      await new Promise((resolve) => setTimeout(resolve, 60));
    } else {
      reader.send(JSON.stringify({ t: 'turn-end', isError: false }));
      await new Promise((resolve) => setTimeout(resolve, 60));
      editor.send(JSON.stringify({ t: 'turn-end', isError: false }));
      await until(() => (parseTurnChanges(editor).length === 1 ? true : undefined));
    }

    const editorReports = parseTurnChanges(editor);
    const readerReports = parseTurnChanges(reader);
    assert.equal(editorReports.length, 1, `editor should report its own edit (${finishOrder})`);
    assert.deepEqual(editorReports[0]?.files, [
      { path: file, change: 'edited', additions: 1, deletions: 0 },
    ]);
    assert.equal(readerReports.length, 0, `read-only overlapping chat must not report editor’s change (${finishOrder})`);
  }
});

test('overlapping chats editing different files each report only their own file', async (t) => {
  const folder = tempFolder(t);
  const fileA = write(folder, 'A.md', 'a0\n');
  const fileB = write(folder, 'B.md', 'b0\n');
  const chatA = fakeSocket();
  const chatB = fakeSocket();
  trackAgentTurns(chatA as never, folder);
  trackAgentTurns(chatB as never, folder);

  const deliveredA: string[] = [];
  const deliveredB: string[] = [];
  chatA.on('message', (raw: Buffer) => deliveredA.push(String(raw)));
  chatB.on('message', (raw: Buffer) => deliveredB.push(String(raw)));

  chatA.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'edit A' })));
  chatB.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'edit B' })));
  await until(() => (deliveredA.length === 1 && deliveredB.length === 1 ? true : undefined));

  chatA.send(JSON.stringify({ t: 'turn-start' }));
  chatB.send(JSON.stringify({ t: 'turn-start' }));

  // Chat A uses Pi file-diff; Chat B uses Codex File change (initially empty, then populated).
  chatB.send(JSON.stringify({ t: 'tool', id: 'fc1', name: 'File change', input: { changes: [] } }));
  chatA.send(JSON.stringify({ t: 'file-diff', id: 'd1', file: fileA, before: 'a0\n', after: 'a0\na1\n', additions: 1, deletions: 0 }));
  fs.writeFileSync(fileA, 'a0\na1\n');
  chatB.send(JSON.stringify({ t: 'tool', id: 'fc1', name: 'File change', input: { changes: [{ path: fileB, kind: 'update' }] } }));
  fs.writeFileSync(fileB, 'b0\nb1\n');

  chatA.send(JSON.stringify({ t: 'turn-end', isError: false }));
  chatB.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await until(() => (parseTurnChanges(chatA).length === 1 && parseTurnChanges(chatB).length === 1 ? true : undefined));

  assert.deepEqual(parseTurnChanges(chatA)[0]?.files?.map((f) => f.path), [fileA]);
  assert.deepEqual(parseTurnChanges(chatB)[0]?.files?.map((f) => f.path), [fileB]);
});

test('overlapping Bash chat does not steal a file explicitly edited by a peer chat, and two Bash chats do not duplicate one edit', async (t) => {
  const folder = tempFolder(t);
  const file = write(folder, 'workflows/user-activity.md', 'start\n');
  const namedChat = fakeSocket();
  const bashChat = fakeSocket();
  trackAgentTurns(namedChat as never, folder);
  trackAgentTurns(bashChat as never, folder);

  const deliveredNamed: string[] = [];
  const deliveredBash: string[] = [];
  namedChat.on('message', (raw: Buffer) => deliveredNamed.push(String(raw)));
  bashChat.on('message', (raw: Buffer) => deliveredBash.push(String(raw)));

  namedChat.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'edit' })));
  bashChat.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'check git status' })));
  await until(() => (deliveredNamed.length === 1 && deliveredBash.length === 1 ? true : undefined));

  namedChat.send(JSON.stringify({ t: 'turn-start' }));
  bashChat.send(JSON.stringify({ t: 'turn-start' }));
  namedChat.send(JSON.stringify({ t: 'tool', id: 'e1', name: 'mcp__stashbase__edit_file', input: { path: file } }));
  bashChat.send(JSON.stringify({ t: 'tool', id: 'b1', name: 'Bash', input: { command: 'git status' } }));
  fs.writeFileSync(file, 'start\nadded\n');

  // Even when the Bash chat finishes first, the named editor owns the file.
  bashChat.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  namedChat.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await until(() => (parseTurnChanges(namedChat).length === 1 ? true : undefined));

  assert.equal(parseTurnChanges(bashChat).length, 0);
  assert.deepEqual(parseTurnChanges(namedChat)[0]?.files?.map((f) => f.path), [file]);

  // Now two Bash chats overlap and only one shell write happens: claimed once, never duplicated.
  const bashA = fakeSocket();
  const bashB = fakeSocket();
  trackAgentTurns(bashA as never, folder);
  trackAgentTurns(bashB as never, folder);
  const deliveredA: string[] = [];
  const deliveredB: string[] = [];
  bashA.on('message', (raw: Buffer) => deliveredA.push(String(raw)));
  bashB.on('message', (raw: Buffer) => deliveredB.push(String(raw)));

  bashA.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'append via shell' })));
  bashB.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'run test' })));
  await until(() => (deliveredA.length === 1 && deliveredB.length === 1 ? true : undefined));

  bashA.send(JSON.stringify({ t: 'turn-start' }));
  bashB.send(JSON.stringify({ t: 'turn-start' }));
  bashA.send(JSON.stringify({ t: 'tool', id: 'ba1', name: 'Bash', input: { command: 'echo x >> workflows/user-activity.md' } }));
  bashB.send(JSON.stringify({ t: 'tool', id: 'bb1', name: 'Bash', input: { command: 'ls' } }));
  fs.writeFileSync(file, 'start\nadded\nshell\n');

  bashA.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await until(() => (parseTurnChanges(bashA).length === 1 ? true : undefined));
  bashB.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(parseTurnChanges(bashA).length, 1);
  assert.equal(parseTurnChanges(bashB).length, 0);
});

test('a second prompt on the same socket waits for the previous turn report before starting its turn', async (t) => {
  const folder = tempFolder(t);
  const file = write(folder, 'Draft.md', 'v0\n');
  const ws = fakeSocket();
  trackAgentTurns(ws as never, folder);

  const delivered: string[] = [];
  ws.on('message', (raw: Buffer) => delivered.push(String(raw)));

  // Turn 1 edits Draft.md.
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'turn 1' })));
  await until(() => (delivered.length === 1 ? true : undefined));
  ws.send(JSON.stringify({ t: 'turn-start' }));
  fs.writeFileSync(file, 'v0\nv1\n');
  ws.send(JSON.stringify({ t: 'turn-end', isError: false }));

  // Turn 2 arrives immediately after turn-end (like a queued follow-up).
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'turn 2' })));
  await until(() => (delivered.length === 2 ? true : undefined));

  // Turn 1's turn-changes event must have been emitted before Turn 2 even started.
  assert.equal(parseTurnChanges(ws).length, 1);

  ws.send(JSON.stringify({ t: 'turn-start' }));
  ws.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(parseTurnChanges(ws).length, 1, 'turn 2 made no edits and must not re-report turn 1');
});

test('an untracked chat whose baseline timed out still shields an overlapping chat from claiming its edit', async (t) => {
  const folder = tempFolder(t);
  const file = write(folder, 'Note.md', 'before\n');

  let blockFirstScan = true;
  let releaseScan!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseScan = resolve; });
  const originalReaddir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof fs.promises.readdir>) => {
    if (blockFirstScan) {
      blockFirstScan = false;
      await blocked;
    }
    return (originalReaddir as (...a: unknown[]) => Promise<unknown>).apply(fs.promises, args);
  });

  const slowChat = fakeSocket();
  const fastChat = fakeSocket();
  trackAgentTurns(slowChat as never, folder, { baselineTimeoutMs: 30 });
  trackAgentTurns(fastChat as never, folder, { baselineTimeoutMs: 500 });

  const deliveredSlow: string[] = [];
  const deliveredFast: string[] = [];
  slowChat.on('message', (raw: Buffer) => deliveredSlow.push(String(raw)));
  fastChat.on('message', (raw: Buffer) => deliveredFast.push(String(raw)));

  slowChat.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'edit note' })));
  await until(() => (deliveredSlow.length === 1 ? true : undefined));
  releaseScan();

  fastChat.emit('message', Buffer.from(JSON.stringify({ t: 'prompt', text: 'summarize' })));
  await until(() => (deliveredFast.length === 1 ? true : undefined));

  slowChat.send(JSON.stringify({ t: 'turn-start' }));
  fastChat.send(JSON.stringify({ t: 'turn-start' }));
  slowChat.send(JSON.stringify({ t: 'tool', id: 'w1', name: 'Write', input: { file_path: file } }));
  fs.writeFileSync(file, 'before\nafter\n');

  fastChat.send(JSON.stringify({ t: 'turn-end', isError: false }));
  slowChat.send(JSON.stringify({ t: 'turn-end', isError: false }));
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(parseTurnChanges(fastChat).length, 0);
});
