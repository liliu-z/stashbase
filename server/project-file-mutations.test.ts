import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { callTool } from './__tests__/mcp-call.ts';
import type { TelemetryEvent } from '../shared/protocols/http/telemetry.ts';

const isolatedEnvNames = [
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'XDG_DATA_HOME',
  'STASHBASE_LOCAL_DATA_ROOT',
] as const;

test('MCP project mutations work outside an active folder and enforce versions', async (t) => {
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-project-mutations-'));
  const originalEnv = new Map(isolatedEnvNames.map((name) => [name, process.env[name]]));
  let clearCurrentFolder: (() => void) | undefined;
  let closeStateDb: (() => void) | undefined;
  let server: HttpServer | undefined;

  t.after(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
    clearCurrentFolder?.();
    closeStateDb?.();
    for (const [name, value] of originalEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(testHome, { recursive: true, force: true });
  });

  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  process.env.LOCALAPPDATA = path.join(testHome, 'LocalAppData');
  process.env.XDG_DATA_HOME = path.join(testHome, 'xdg-data');
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(testHome, 'stashbase-data');

  const [
    { default: express },
    folder,
    projectRoutes,
    mcpRoutes,
    projectMutations,
    stateDb,
    state,
  ] = await Promise.all([
    import('express'),
    import('./folder.ts'),
    import('./routes/project-files.ts'),
    import('./routes/mcp-http.ts'),
    import('./project-file-mutations.ts'),
    import('./state-db.ts'),
    import('./state.ts'),
  ]);
  clearCurrentFolder = folder.clearCurrentFolder;
  closeStateDb = stateDb.closeStateDb;
  const { telemetry } = await import('./telemetry.ts');
  const fileEvents: TelemetryEvent[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: TelemetryEvent) => { fileEvents.push(event); });

  const root = path.join(testHome, 'Library Folder');
  const source = path.join(root, 'Drafts', 'Note.md');
  const target = path.join(root, 'Archive', 'Note.md');
  fs.mkdirSync(root, { recursive: true });
  await folder.openProjectFolder(root);
  folder.clearCurrentFolder();
  assert.equal(folder.getCurrentFolder(), null);

  const app = express();
  app.use(express.json());
  projectRoutes.mount(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server?.once('listening', resolve);
    server?.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const token = 'a'.repeat(64);
  mcpRoutes.mount(app, { webBase: base, getToken: () => token });

  const created = await callTool(base, token, 'write_file', {
    path: source,
    content: 'version one',
  });
  assert.ok(created.version);
  assert.equal('content' in created, false);
  assert.equal(fs.readFileSync(source, 'utf8'), 'version one');
  assert.equal(folder.getCurrentFolder(), null);

  const unchanged = await callTool(base, token, 'write_file', { path: source, content: 'version one' });
  assert.equal(unchanged.changed, false);
  await callTool(base, token, 'read_file', { path: source });
  assert.deepEqual(fileEvents, [
    { event: 'project_file_operation', operation: 'write', origin: 'mcp', outcome: 'success', changed: true },
    { event: 'project_file_operation', operation: 'write', origin: 'mcp', outcome: 'success', changed: false },
    { event: 'project_file_operation', operation: 'read', origin: 'mcp', outcome: 'success' },
  ]);

  // The stdio adapter crosses HTTP, while an in-app session remains attributed
  // to its validated runtime rather than the transport hint or another chat.
  const { createHttpProjectOperations } = await import('../mcp/project-operations-http.ts');
  const { registerAttributedAgentSession, unregisterAttributedAgentSession } = await import('./agent-session-registry.ts');
  registerAttributedAgentSession('file-telemetry-session', {
    agentId: 'codex', windowId: 'file-telemetry-window', boundFolder: () => root, turnInFlight: () => true,
  });
  t.after(() => unregisterAttributedAgentSession('file-telemetry-session'));
  await createHttpProjectOperations(base).read(source);
  await createHttpProjectOperations(base, 'file-telemetry-window', 'file-telemetry-session').read(source);
  const ordinaryHttpRead = await fetch(`${base}/api/project/file?path=${encodeURIComponent(source)}`);
  assert.equal(ordinaryHttpRead.status, 200);
  await ordinaryHttpRead.body?.cancel();
  assert.deepEqual(fileEvents.slice(-3), [
    { event: 'project_file_operation', operation: 'read', origin: 'mcp', outcome: 'success' },
    { event: 'project_file_operation', operation: 'read', origin: 'agent', runtime: 'codex', outcome: 'success' },
    { event: 'project_file_operation', operation: 'read', origin: 'http', outcome: 'success' },
  ]);

  const corruptedFormula = `[
P_0=\frac{EPS_{\text{FY28}}\times PE}{1+r}
]`;
  assert.match(corruptedFormula, /[\u0008\u000c]/);
  const corruptedSource = path.join(root, 'Drafts', 'Corrupted formula.md');
  await assert.rejects(
    callTool(base, token, 'write_file', {
      path: corruptedSource,
      content: corruptedFormula,
    }),
    /INVALID_TEXT_CONTENT|String\.raw/,
  );
  assert.equal(fs.existsSync(corruptedSource), false);

  if (process.platform === 'win32') {
    // Windows reported these as ENOENT/EINVAL; `:` also left an empty hidden
    // `.note.md` behind, because the staged name became an alternate data stream.
    const draftsBefore = fs.readdirSync(path.join(root, 'Drafts')).sort();
    for (const name of ['What is this?.md', 'note.md:hidden.md']) {
      await assert.rejects(
        callTool(base, token, 'write_file', { path: path.join(root, 'Drafts', name), content: 'draft' }),
        /INVALID_FILE_WRITE|not a valid Windows file name/,
      );
    }
    assert.deepEqual(fs.readdirSync(path.join(root, 'Drafts')).sort(), draftsBefore);
  }

  const literalFormula = String.raw`$$
P_0=\frac{EPS_{\text{FY28}}\times PE}{1+r}
$$`;
  const formulaCreated = await callTool(base, token, 'write_file', {
    path: corruptedSource,
    content: literalFormula,
  });
  assert.equal(fs.readFileSync(corruptedSource, 'utf8'), literalFormula);
  await assert.rejects(
    callTool(base, token, 'edit_file', {
      path: corruptedSource,
      old_text: 'PE',
      new_text: corruptedFormula,
      baseVersion: formulaCreated.version,
    }),
    /INVALID_TEXT_CONTENT|String\.raw/,
  );
  assert.equal(fs.readFileSync(corruptedSource, 'utf8'), literalFormula);

  const { beginTurnBaseline, finishTurn, turnChangeBefore } = await import('./turn-changes.ts');
  const emptyPath = path.join(root, 'empty.md');
  const empty = await callTool(base, token, 'write_file', { path: emptyPath, content: '' });
  const beforeEmptyEdit = await beginTurnBaseline(root);
  await callTool(base, token, 'edit_file', {
    path: emptyPath, old_text: '', new_text: 'First paragraph.\n', baseVersion: empty.version,
  });
  assert.equal(fs.readFileSync(emptyPath, 'utf8'), 'First paragraph.\n');
  const turn = await finishTurn(beforeEmptyEdit);
  assert.ok(turn);
  assert.deepEqual(turn.files.map(({ change }) => change), ['edited']);
  assert.equal(turnChangeBefore(root, turn.turnId, emptyPath)?.before, '');
  await assert.rejects(callTool(base, token, 'suggest_edits', {
    path: emptyPath, content: 'Must not be written.', folder: root,
  }), /unknown tool|not found|not available/i);
  assert.equal(fs.readFileSync(emptyPath, 'utf8'), 'First paragraph.\n');
  await assert.rejects(callTool(base, token, 'edit_file', {
    path: emptyPath, old_text: '', new_text: 'Overwritten',
  }), /EDIT_MISMATCH/);
  await assert.rejects(callTool(base, token, 'edit_file', {
    path: emptyPath, old_text: 'Text from the older snapshot', new_text: 'Stale', baseVersion: empty.version,
  }), /FILE_CHANGED/);
  assert.deepEqual(fileEvents.slice(-2), [
    { event: 'project_file_operation', operation: 'edit', origin: 'mcp', outcome: 'failed' },
    { event: 'project_file_operation', operation: 'edit', origin: 'mcp', outcome: 'conflict' },
  ]);
  assert.equal(fs.readFileSync(emptyPath, 'utf8'), 'First paragraph.\n');

  const literalReplacement = "$& $$ $` $' $1";
  for (const replaceAll of [false, true]) {
    const literalPath = path.join(root, `literal-${replaceAll}.md`);
    const initial = replaceAll ? 'before old old after' : 'before old after';
    const written = await callTool(base, token, 'write_file', { path: literalPath, content: initial });
    const editedLiteral = await callTool(base, token, 'edit_file', {
      path: literalPath, old_text: 'old', new_text: literalReplacement,
      replace_all: replaceAll, baseVersion: written.version,
    });
    assert.ok(editedLiteral.version);
    assert.equal(fs.readFileSync(literalPath, 'utf8'), replaceAll
      ? `before ${literalReplacement} ${literalReplacement} after`
      : `before ${literalReplacement} after`);
  }

  // Without baseVersion or explicit overwrite=true, write_file refuses to silently
  // replace an existing file with different content.
  await assert.rejects(
    callTool(base, token, 'write_file', {
      path: source,
      content: 'silent overwrite attempt',
    }),
    /409|FILE_EXISTS/,
  );
  assert.equal(fs.readFileSync(source, 'utf8'), 'version one');

  const updated = await callTool(base, token, 'write_file', {
    path: source,
    content: 'version two',
    baseVersion: created.version,
  });
  assert.ok(updated.version);

  // Explicit overwrite=true replaces an existing file without baseVersion.
  const forcedPath = path.join(root, 'Drafts', 'Forced.md');
  await callTool(base, token, 'write_file', { path: forcedPath, content: 'initial' });
  await assert.rejects(
    callTool(base, token, 'write_file', { path: forcedPath, content: 'replaced' }),
    /409|FILE_EXISTS/,
  );
  const forced = await callTool<{ version: string; changed: boolean }>(base, token, 'write_file', {
    path: forcedPath,
    content: 'replaced',
    overwrite: true,
  });
  assert.equal(forced.changed, true);
  assert.equal(fs.readFileSync(forcedPath, 'utf8'), 'replaced');
  await callTool(base, token, 'delete_file', { path: forcedPath });
  const exact = await callTool<{ mode: string; hits: { content?: string; fileName?: string }[] }>(
    base,
    token,
    'search_project',
    {
      query: 'version two',
      mode: 'keyword',
      folder: root,
    },
  );
  assert.equal(exact.mode, 'keyword');
  assert.equal(exact.hits[0]?.fileName, source.replace(/\\/g, '/'));
  assert.match(exact.hits[0]?.content ?? '', /version two/);
  await assert.rejects(
    callTool(base, token, 'write_file', {
      path: source,
      content: 'stale writer',
      baseVersion: created.version,
    }),
    /409|FILE_CHANGED/,
  );

  const edited = await callTool(base, token, 'edit_file', {
    path: source,
    old_text: 'version two',
    new_text: 'version three',
    baseVersion: updated.version,
  });
  assert.equal(edited.replacements, 1);
  assert.equal(fs.readFileSync(source, 'utf8'), 'version three');
  assert.deepEqual(fileEvents.at(-1), {
    event: 'project_file_operation', operation: 'edit', origin: 'mcp', outcome: 'success', changed: true,
  });
  const beforeUnchangedEdit = fileEvents.length;
  await callTool(base, token, 'edit_file', { path: source, old_text: 'version three', new_text: 'version three' });
  assert.deepEqual(fileEvents.slice(beforeUnchangedEdit), [{
    event: 'project_file_operation', operation: 'edit', origin: 'mcp', outcome: 'success', changed: false,
  }], 'one edit result, with no extra count for its internal read or write');

  const moved = await callTool(base, token, 'move_file', {
    path: source,
    new_path: target,
  });
  assert.equal(moved.linksUpdated, 0);
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'version three');

  const lower = path.join(root, 'Archive', 'note.md');
  await callTool(base, token, 'move_file', { path: target, new_path: lower });
  assert.deepEqual(fs.readdirSync(path.dirname(lower)).filter(name => name.toLowerCase() === 'note.md'), ['note.md']);
  assert.equal(fs.readFileSync(lower, 'utf8'), 'version three');
  const deleted = await callTool(base, token, 'delete_file', { path: lower });
  assert.equal(deleted.alreadyGone, false);
  assert.equal(fs.existsSync(lower), false);

  const jsonSource = path.join(root, 'Data', 'config.JSON');
  const jsonTarget = path.join(root, 'Archive', 'config.JSON');
  const jsonCreated = await callTool(base, token, 'write_file', {
    path: jsonSource,
    content: '\uFEFF{\r\n  "z": 1,\r\n  "broken":\r\n',
  });
  const jsonRead = await callTool(base, token, 'read_file', { path: jsonSource });
  assert.equal(jsonRead.format, 'json');
  assert.equal(jsonRead.content, '\uFEFF{\r\n  "z": 1,\r\n  "broken":\r\n');
  const jsonEdited = await callTool(base, token, 'edit_file', {
    path: jsonSource,
    old_text: '"z": 1',
    new_text: '"z": 2',
    baseVersion: jsonCreated.version,
  });
  assert.equal(jsonEdited.replacements, 1);
  assert.equal(fs.readFileSync(jsonSource, 'utf8'), '\uFEFF{\r\n  "z": 2,\r\n  "broken":\r\n');
  await assert.rejects(callTool(base, token, 'write_file', {
    path: jsonSource,
    content: '{}',
    baseVersion: jsonCreated.version,
  }), /409|FILE_CHANGED/);
  await callTool(base, token, 'move_file', { path: jsonSource, new_path: jsonTarget });
  assert.equal(fs.existsSync(jsonSource), false);
  assert.equal(fs.readFileSync(jsonTarget, 'utf8').includes('"z": 2'), true);
  await callTool(base, token, 'delete_file', { path: jsonTarget });
  assert.equal(fs.existsSync(jsonTarget), false);

  // Existing UTF-8 HTML/HTM files preserve BOM and CRLF on whole-file writes and edits,
  // while newly created HTML files keep the exact bytes written.
  for (const ext of ['html', 'htm']) {
    const htmlPath = path.join(root, `page.${ext}`);
    const initialHtml = '\uFEFF<!doctype html>\r\n<html>\r\n<body>Old</body>\r\n</html>\r\n';
    fs.writeFileSync(htmlPath, initialHtml, 'utf8');
    const htmlRead = await callTool<{ content: string; version: string }>(base, token, 'read_file', { path: htmlPath });
    const rewritten = await callTool<{ version: string; changed: boolean }>(base, token, 'write_file', {
      path: htmlPath,
      content: '<!doctype html>\n<html>\n<body>Updated</body>\n</html>\n',
      baseVersion: htmlRead.version,
    });
    assert.equal(rewritten.changed, true);
    assert.ok(rewritten.version);
    assert.equal(
      fs.readFileSync(htmlPath, 'utf8'),
      '\uFEFF<!doctype html>\r\n<html>\r\n<body>Updated</body>\r\n</html>\r\n',
    );
    const editedHtml = await callTool<{ replacements: number; version: string }>(base, token, 'edit_file', {
      path: htmlPath,
      old_text: 'Updated',
      new_text: 'Edited',
      baseVersion: rewritten.version,
    });
    assert.equal(editedHtml.replacements, 1);
    assert.equal(
      fs.readFileSync(htmlPath, 'utf8'),
      '\uFEFF<!doctype html>\r\n<html>\r\n<body>Edited</body>\r\n</html>\r\n',
    );
    await assert.rejects(
      callTool(base, token, 'write_file', { path: htmlPath, content: '<p>stale</p>', baseVersion: htmlRead.version }),
      /409|FILE_CHANGED/,
    );
    await callTool(base, token, 'delete_file', { path: htmlPath });
  }
  const freshHtmlPath = path.join(root, 'fresh.html');
  await callTool(base, token, 'write_file', { path: freshHtmlPath, content: '<p>fresh</p>\n' });
  assert.equal(fs.readFileSync(freshHtmlPath, 'utf8'), '<p>fresh</p>\n');
  await callTool(base, token, 'delete_file', { path: freshHtmlPath });

  const textSource = path.join(root, 'Plain', 'README.TXT');
  const textTarget = path.join(root, 'Archive', 'README.TXT');
  const textLinkSource = path.join(root, 'Plain text link.md');
  fs.writeFileSync(textLinkSource, '[Plain text](Plain/README.TXT)\n', 'utf8');
  const textCreated = await callTool(base, token, 'write_file', {
    path: textSource,
    content: '\uFEFF# literal heading\r\n[link](Note.md)\r\n',
  });
  const textRead = await callTool(base, token, 'read_file', { path: textSource });
  assert.equal(textRead.format, 'txt');
  assert.equal(textRead.content, '\uFEFF# literal heading\r\n[link](Note.md)\r\n');
  const textEdited = await callTool(base, token, 'edit_file', {
    path: textSource,
    old_text: 'literal heading',
    new_text: 'literal source',
    baseVersion: textCreated.version,
  });
  assert.equal(textEdited.replacements, 1);
  assert.equal(fs.readFileSync(textSource, 'utf8'), '\uFEFF# literal source\r\n[link](Note.md)\r\n');
  fs.writeFileSync(textSource, '\uFEFFexternal\r\nchange\r\n', 'utf8');
  await assert.rejects(callTool(base, token, 'write_file', {
    path: textSource,
    content: 'stale writer',
    baseVersion: textEdited.version,
  }), /409|FILE_CHANGED/);
  assert.equal(fs.readFileSync(textSource, 'utf8'), '\uFEFFexternal\r\nchange\r\n');
  const textMoved = await callTool(base, token, 'move_file', { path: textSource, new_path: textTarget });
  assert.equal(textMoved.linksUpdated, 1);
  assert.equal(fs.readFileSync(textLinkSource, 'utf8'), '[Plain text](Archive/README.TXT)\n');
  assert.equal(fs.existsSync(textSource), false);
  assert.equal(fs.readFileSync(textTarget, 'utf8'), '\uFEFFexternal\r\nchange\r\n');
  await callTool(base, token, 'delete_file', { path: textTarget });
  assert.equal(fs.existsSync(textTarget), false);

  const invalidText = path.join(root, 'Plain', 'broken.txt');
  fs.mkdirSync(path.dirname(invalidText), { recursive: true });
  const invalidBytes = Buffer.from([0x66, 0x6f, 0x80, 0x6f]);
  fs.writeFileSync(invalidText, invalidBytes);
  const legacyRead = await callTool(base, token, 'read_file', { path: invalidText });
  assert.equal(legacyRead.content, 'fo€o');
  assert.equal(legacyRead.encoding, 'windows-1252');
  assert.equal(legacyRead.readOnly, true);
  assert.equal(legacyRead.version, undefined);
  await assert.rejects(callTool(base, token, 'edit_file', {
    path: invalidText,
    old_text: 'fo€o',
    new_text: 'bar',
  }), /415|UNSUPPORTED_ENCODING/);
  assert.deepEqual(fs.readFileSync(invalidText), invalidBytes);

  const legacyCsv = path.join(root, 'Plain', 'export.csv');
  const legacyCsvBytes = Buffer.from('Client;Amount\r\nCaf\xe9;\x80 120,45\r\n', 'latin1');
  fs.writeFileSync(legacyCsv, legacyCsvBytes);
  const legacyCsvRead = await callTool(base, token, 'read_file', { path: legacyCsv });
  assert.equal(legacyCsvRead.content, 'Client;Amount\r\nCafé;€ 120,45\r\n');
  assert.equal(legacyCsvRead.encoding, 'windows-1252');
  assert.equal(legacyCsvRead.readOnly, true);
  assert.equal(legacyCsvRead.version, undefined);
  await assert.rejects(callTool(base, token, 'edit_file', {
    path: legacyCsv,
    old_text: 'Café',
    new_text: 'Cafe',
  }), /415|UNSUPPORTED_ENCODING/);
  assert.deepEqual(fs.readFileSync(legacyCsv), legacyCsvBytes);
  await callTool(base, token, 'delete_file', { path: legacyCsv });

  const movedInvalidText = path.join(root, 'Archive', 'broken.txt');
  await callTool(base, token, 'move_file', {
    path: invalidText,
    new_path: movedInvalidText,
  });
  assert.equal(fs.existsSync(invalidText), false);
  assert.deepEqual(fs.readFileSync(movedInvalidText), invalidBytes);
  await callTool(base, token, 'delete_file', { path: movedInvalidText });

  const oversizedText = path.join(root, 'Plain', 'oversized.txt');
  const movedOversizedText = path.join(root, 'Archive', 'oversized.txt');
  fs.writeFileSync(oversizedText, Buffer.alloc((8 * 1024 * 1024) + 1, 0x61));
  await callTool(base, token, 'move_file', {
    path: oversizedText,
    new_path: movedOversizedText,
  });
  assert.equal(fs.existsSync(oversizedText), false);
  assert.equal(fs.statSync(movedOversizedText).size, (8 * 1024 * 1024) + 1);
  await callTool(base, token, 'delete_file', { path: movedOversizedText });

  const opaqueSource = path.join(root, 'Data', 'script.ts');
  fs.writeFileSync(opaqueSource, 'export const value = 1;');
  assert.equal((await callTool(base, token, 'read_file', { path: opaqueSource })).content, 'export const value = 1;');
  // Agents move the same ordinary files Files can; the extension still can't change.
  await assert.rejects(callTool(base, token, 'move_file', {
    path: opaqueSource,
    new_path: path.join(root, 'Archive', 'script.js'),
  }), /keep the original extension/);
  assert.equal(fs.readFileSync(opaqueSource, 'utf8'), 'export const value = 1;');
  // A missing source and a folder get refusals the agent can act on, including
  // when a parallel move of the same file wins the race.
  await assert.rejects(callTool(base, token, 'move_file', {
    path: path.join(root, 'Data', 'missing.ts'),
    new_path: path.join(root, 'Archive', 'missing.ts'),
  }), /not found/);
  const opaqueFolder = path.join(root, 'Data', 'Series');
  fs.mkdirSync(opaqueFolder);
  await assert.rejects(callTool(base, token, 'move_file', {
    path: opaqueFolder,
    new_path: path.join(root, 'Archive', 'Series'),
  }), /one file at a time, not folders/);
  assert.equal(fs.statSync(opaqueFolder).isDirectory(), true);
  fs.rmdirSync(opaqueFolder);
  const raced = path.join(root, 'Data', 'raced.ts');
  fs.writeFileSync(raced, 'raced');
  const races = await Promise.allSettled(['first', 'second'].map((name) => callTool(base, token, 'move_file', {
    path: raced,
    new_path: path.join(root, 'Archive', `${name}.ts`),
  })));
  assert.deepEqual(races.map((race) => race.status).sort(), ['fulfilled', 'rejected']);
  assert.match(String(races.find((race): race is PromiseRejectedResult => race.status === 'rejected')?.reason), /not found/);
  const winner = races.find((race): race is PromiseFulfilledResult<{ path: string }> => race.status === 'fulfilled');
  assert.equal(fs.readFileSync(winner!.value.path, 'utf8'), 'raced');
  for (const name of ['first', 'second']) fs.rmSync(path.join(root, 'Archive', `${name}.ts`), { force: true });

  const opaqueTarget = path.join(root, 'Archive', 'script.ts');
  const agentMoved = await callTool(base, token, 'move_file', { path: opaqueSource, new_path: opaqueTarget });
  assert.equal(agentMoved.path, opaqueTarget.replace(/\\/g, '/'));
  assert.equal(fs.existsSync(opaqueSource), false);
  assert.equal(fs.readFileSync(opaqueTarget, 'utf8'), 'export const value = 1;');
  const workbenchDeleted = await projectMutations.deleteProjectFile(opaqueTarget);
  assert.equal(workbenchDeleted.alreadyGone, false);
  assert.equal(fs.existsSync(opaqueTarget), false);

  // One undecodable HTML file elsewhere in the project must not block a move.
  const legacyHtml = path.join(root, 'Legacy', 'export.htm');
  fs.mkdirSync(path.dirname(legacyHtml), { recursive: true });
  fs.writeFileSync(legacyHtml, Buffer.from('<meta charset="windows-1252"><p>caf\xe9 \x80</p>', 'latin1'));
  const legacyLinker = path.join(root, 'Legacy', 'links.md');
  fs.writeFileSync(legacyLinker, '[minutes](minutes.md)\n');
  const legacyMoveSource = path.join(root, 'Legacy', 'minutes.md');
  fs.writeFileSync(legacyMoveSource, '# Minutes\n');
  const legacyMoved = await callTool(base, token, 'move_file', {
    path: legacyMoveSource,
    new_path: path.join(root, 'Legacy', 'summer-minutes.md'),
  });
  assert.equal(legacyMoved.linksUpdated, 1);
  assert.deepEqual(legacyMoved.linksSkipped, ['Legacy/export.htm']);
  assert.equal(fs.readFileSync(legacyLinker, 'utf8'), '[minutes](summer-minutes.md)\n');
  const archive = path.join(root, 'Legacy', 'regatta.zip');
  const movedArchive = path.join(root, 'Archive', 'regatta.zip');
  const archiveBytes = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...Buffer.alloc(18)]);
  fs.writeFileSync(archive, archiveBytes);
  const movedWithDefaultCascade = await callTool(base, token, 'move_file', { path: archive, new_path: movedArchive });
  assert.deepEqual(movedWithDefaultCascade.linksSkipped, ['Legacy/export.htm']);
  assert.deepEqual(fs.readFileSync(movedArchive), archiveBytes);

  const legacyText = path.join(root, 'Legacy', 'newsletter.txt');
  fs.writeFileSync(legacyText, Buffer.from('\ufeffSoirée', 'utf16le'));
  const sync = await state.syncFolderNow(root);
  assert.deepEqual(sync.failed, []);
  for (const [query, file] of [['café', legacyHtml], ['Soirée', legacyText]] as const) {
    const search = await callTool<{ hits: { content?: string; fileName?: string }[] }>(
      base, token, 'search_project', { query, mode: 'keyword', folder: root },
    );
    assert.equal(search.hits[0]?.fileName, file.replace(/\\/g, '/'));
    assert.ok(search.hits[0]?.content?.includes(query));
  }
  fs.rmSync(path.dirname(legacyHtml), { recursive: true, force: true });

  await t.test('deletes exact generic file paths without interpreting their contents', async () => {
    const script = path.join(root, 'Data', 'build (test).mjs');
    await callTool(base, token, 'write_file', { path: script, content: 'export const value = 1;\n' });
    const sibling = `${script}.md`;
    fs.writeFileSync(sibling, '# User-owned sibling\n');
    const genericFiles = [
      [script, null],
      [path.join(root, 'Data', '.env'), Buffer.from('TOKEN=example\n')],
      [path.join(root, 'Data', 'Makefile'), Buffer.from('build:\n\techo hello\n')],
      [path.join(root, 'Data', 'unknown.blob'), Buffer.from([0x00, 0xff, 0x80])],
    ] as const;
    for (const [sourcePath, bytes] of genericFiles) {
      if (bytes) fs.writeFileSync(sourcePath, bytes);
      const result = await callTool(base, token, 'delete_file', { path: sourcePath });
      assert.equal(result.alreadyGone, false);
      assert.equal(fs.existsSync(sourcePath), false);
      const repeated = await callTool(base, token, 'delete_file', { path: sourcePath });
      assert.equal(repeated.alreadyGone, true);
    }
    assert.equal(fs.readFileSync(sibling, 'utf8'), '# User-owned sibling\n');
  });

  await t.test('generic deletion refuses protected paths, other projects and non-files', async () => {
    const protectedFile = path.join(root, '.git', 'keep.mjs');
    fs.mkdirSync(path.dirname(protectedFile), { recursive: true });
    fs.writeFileSync(protectedFile, 'keep');
    await assert.rejects(callTool(base, token, 'delete_file', { path: protectedFile }), /INVALID_FILE_WRITE/);
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'keep');

    const directory = path.join(root, 'Data', 'directory.mjs');
    fs.mkdirSync(directory);
    await assert.rejects(callTool(base, token, 'delete_file', { path: directory }), /not a regular file/);
    assert.equal(fs.statSync(directory).isDirectory(), true);

    const other = path.join(testHome, 'Other project');
    const outside = path.join(other, 'keep.mjs');
    fs.mkdirSync(other);
    fs.writeFileSync(outside, 'keep');
    await folder.openProjectFolder(other);
    folder.clearCurrentFolder();
    await assert.rejects(createHttpProjectOperations(base, 'file-telemetry-window', 'file-telemetry-session').delete(outside), { code: 'PROJECT_SCOPE_MISMATCH' });
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
    if (process.platform !== 'win32') {
      const protectedAlias = path.join(root, 'git-alias');
      fs.symlinkSync(path.dirname(protectedFile), protectedAlias);
      await assert.rejects(callTool(base, token, 'delete_file', { path: path.join(protectedAlias, 'keep.mjs') }), /INVALID_FILE_WRITE/);
      assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'keep');
      const escape = path.join(root, 'escape');
      fs.symlinkSync(other, escape);
      await assert.rejects(callTool(base, token, 'delete_file', { path: path.join(escape, 'keep.mjs') }), /symlink/);
      assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
    }
  });

  const audioSource = path.join(root, 'Recordings', 'meeting.wav');
  const audioTarget = path.join(root, 'Archive', 'meeting.wav');
  fs.mkdirSync(path.dirname(audioSource), { recursive: true });
  fs.writeFileSync(audioSource, Buffer.from([0x52, 0x49, 0x46, 0x46, 0xff, 0x00, 0x80]));
  const movedAudio = await callTool(base, token, 'move_file', {
    path: audioSource,
    new_path: audioTarget,
  });
  assert.equal(movedAudio.path, audioTarget.replace(/\\/g, '/'));
  assert.deepEqual(fs.readFileSync(audioTarget), Buffer.from([0x52, 0x49, 0x46, 0x46, 0xff, 0x00, 0x80]));

  // Workbench-visible hidden directories remain outside semantic and
  // Preparation lifecycles when a source is moved into them.
  fs.mkdirSync(path.join(root, '.private'), { recursive: true });
  const hiddenTextSource = path.join(root, 'Archive', 'hidden-bound.md');
  const hiddenTextTarget = path.join(root, '.private', 'hidden-bound.md');
  fs.writeFileSync(hiddenTextSource, '# Hidden-bound note\n');
  const movedHiddenText = await projectMutations.moveProjectFile(hiddenTextSource, hiddenTextTarget);
  assert.equal(movedHiddenText.indexWarning, undefined);
  assert.equal(fs.readFileSync(hiddenTextTarget, 'utf8'), '# Hidden-bound note\n');

  const hiddenAudioSource = path.join(root, 'Archive', 'hidden-bound.wav');
  const hiddenAudioTarget = path.join(root, '.private', 'hidden-bound.wav');
  fs.writeFileSync(hiddenAudioSource, Buffer.from([0x52, 0x49, 0x46, 0x46]));
  const movedHiddenAudio = await projectMutations.moveProjectFile(hiddenAudioSource, hiddenAudioTarget);
  assert.equal(movedHiddenAudio.indexWarning, undefined);
  assert.equal(fs.existsSync(hiddenAudioTarget), true);

  await t.test('edit_file matches multi-line LF excerpts against CRLF and CR files while preserving source line endings', async () => {
    const crlfPath = path.join(root, 'Drafts', 'crlf-multiline.md');
    fs.writeFileSync(crlfPath, '\uFEFF# Title\r\n\r\nalpha\r\nbeta\r\nalpha\r\nbeta\r\n', 'utf8');
    const initial = await callTool<{ version: string }>(base, token, 'read_file', { path: crlfPath });
    await assert.rejects(
      callTool(base, token, 'edit_file', {
        path: crlfPath,
        old_text: 'alpha\nbeta',
        new_text: 'ALPHA\nbeta',
        baseVersion: initial.version,
      }),
      /EDIT_AMBIGUOUS/,
    );
    const replacedAll = await callTool<{ replacements: number; version: string }>(base, token, 'edit_file', {
      path: crlfPath,
      old_text: 'alpha\nbeta',
      new_text: 'ALPHA\nbeta',
      replace_all: true,
      baseVersion: initial.version,
    });
    assert.equal(replacedAll.replacements, 2);
    assert.equal(
      fs.readFileSync(crlfPath, 'utf8'),
      '\uFEFF# Title\r\n\r\nALPHA\r\nbeta\r\nALPHA\r\nbeta\r\n',
    );
    const single = await callTool<{ replacements: number }>(base, token, 'edit_file', {
      path: crlfPath,
      old_text: '# Title\n\nALPHA\nbeta',
      new_text: '# Title\n\ngamma\ndelta',
      baseVersion: replacedAll.version,
    });
    assert.equal(single.replacements, 1);
    assert.equal(
      fs.readFileSync(crlfPath, 'utf8'),
      '\uFEFF# Title\r\n\r\ngamma\r\ndelta\r\nALPHA\r\nbeta\r\n',
    );

    const crPath = path.join(root, 'Drafts', 'cr-multiline.txt');
    fs.writeFileSync(crPath, 'first\rsecond\rthird\r', 'utf8');
    const crRead = await callTool<{ version: string }>(base, token, 'read_file', { path: crPath });
    const crEdited = await callTool<{ replacements: number }>(base, token, 'edit_file', {
      path: crPath,
      old_text: 'first\nsecond',
      new_text: 'FIRST\nsecond',
      baseVersion: crRead.version,
    });
    assert.equal(crEdited.replacements, 1);
    assert.equal(fs.readFileSync(crPath, 'utf8'), 'FIRST\rsecond\rthird\r');

    const csvPath = path.join(root, 'Drafts', 'quoted-cell.csv');
    fs.writeFileSync(csvPath, 'a,b\r\n"cell1\ncell2",1\r\n"other1\nother2",2\r\n', 'utf8');
    const csvRead = await callTool<{ version: string }>(base, token, 'read_file', { path: csvPath });
    const csvEdited = await callTool<{ replacements: number }>(base, token, 'edit_file', {
      path: csvPath,
      old_text: 'a,b\n"cell1\ncell2",1',
      new_text: 'a,b\n"cell1\ncell2 edited",1',
      baseVersion: csvRead.version,
    });
    assert.equal(csvEdited.replacements, 1);
    assert.equal(
      fs.readFileSync(csvPath, 'utf8'),
      'a,b\r\n"cell1\ncell2 edited",1\r\n"other1\nother2",2\r\n',
    );

    const lfPath = path.join(root, 'Drafts', 'lf-multiline.md');
    fs.writeFileSync(lfPath, 'one\ntwo\nthree\n', 'utf8');
    const lfRead = await callTool<{ version: string }>(base, token, 'read_file', { path: lfPath });
    const lfEdited = await callTool<{ replacements: number }>(base, token, 'edit_file', {
      path: lfPath,
      old_text: 'one\r\ntwo',
      new_text: 'ONE\r\ntwo',
      baseVersion: lfRead.version,
    });
    assert.equal(lfEdited.replacements, 1);
    assert.equal(fs.readFileSync(lfPath, 'utf8'), 'ONE\ntwo\nthree\n');

    const mixedPath = path.join(root, 'Drafts', 'mixed-literal-first.csv');
    fs.writeFileSync(mixedPath, 'col\r\n"x\ny"\r\n"x\r\ny"\r\n', 'utf8');
    const mixedRead = await callTool<{ version: string }>(base, token, 'read_file', { path: mixedPath });
    const mixedEdited = await callTool<{ replacements: number }>(base, token, 'edit_file', {
      path: mixedPath,
      old_text: '"x\ny"',
      new_text: '"x\nY"',
      baseVersion: mixedRead.version,
    });
    assert.equal(mixedEdited.replacements, 1);
    assert.equal(fs.readFileSync(mixedPath, 'utf8'), 'col\r\n"x\nY"\r\n"x\r\ny"\r\n');

    const leadingLfPath = path.join(root, 'Drafts', 'crlf-leading-lf.md');
    fs.writeFileSync(leadingLfPath, '# Notes\r\nTODO\r\nKeep\r\n', 'utf8');
    const leadingLfRead = await callTool<{ version: string }>(base, token, 'read_file', { path: leadingLfPath });
    const leadingLfEdited = await callTool<{ replacements: number }>(base, token, 'edit_file', {
      path: leadingLfPath,
      old_text: '\nTODO',
      new_text: '',
      baseVersion: leadingLfRead.version,
    });
    assert.equal(leadingLfEdited.replacements, 1);
    assert.equal(fs.readFileSync(leadingLfPath, 'utf8'), '# Notes\r\nKeep\r\n');
  });

  assert.equal(folder.getCurrentFolder(), null);
});

test('MCP move_file and delete_file preserve and clean up on-demand .wav transcripts', async (t) => {
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-audio-mutations-'));
  const originalEnv = new Map(isolatedEnvNames.map((name) => [name, process.env[name]]));
  let clearCurrentFolder: (() => void) | undefined;
  let closeStateDb: (() => void) | undefined;
  let server: HttpServer | undefined;

  t.after(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
    clearCurrentFolder?.();
    closeStateDb?.();
    for (const [name, value] of originalEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(testHome, { recursive: true, force: true });
  });

  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  process.env.LOCALAPPDATA = path.join(testHome, 'AppData', 'Local');
  process.env.XDG_DATA_HOME = path.join(testHome, '.local', 'share');
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(testHome, 'AppData', 'Local', 'StashBase');

  const [expressModule, folder, projectRoutes, mcpRoutes, derivedStore, audioTx, stateDb] = await Promise.all([
    import('express'),
    import('./folder.ts'),
    import('./routes/project-files.ts'),
    import('./routes/mcp-http.ts'),
    import('./derived-store.ts'),
    import('./audio-transcription.ts'),
    import('./state-db.ts'),
  ]);
  clearCurrentFolder = folder.clearCurrentFolder;
  closeStateDb = stateDb.closeStateDb;

  const root = path.join(testHome, 'Project');
  fs.mkdirSync(root, { recursive: true });
  await folder.openProjectFolder(root);
  folder.clearCurrentFolder();

  const app = expressModule.default();
  app.use(expressModule.default.json());
  projectRoutes.mount(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server?.once('listening', resolve);
    server?.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const token = 'b'.repeat(64);
  mcpRoutes.mount(app, { webBase: base, getToken: () => token });

  const audioSource = path.join(root, 'Recordings', 'meeting.wav');
  const audioTarget = path.join(root, 'Archive', 'meeting.wav');
  fs.mkdirSync(path.dirname(audioSource), { recursive: true });
  fs.writeFileSync(audioSource, Buffer.from([0x52, 0x49, 0x46, 0x46, 0xff, 0x00, 0x80]));
  derivedStore.registerDerivedSource(audioSource);
  const audioNote = derivedStore.derivedNoteFor(audioSource);
  fs.mkdirSync(path.dirname(audioNote), { recursive: true });
  fs.writeFileSync(audioNote, `[00:01] Action item\n\n${audioTx.AUDIO_COMPLETE_MARKER}`);

  const movedAudio = await callTool<{ path: string }>(base, token, 'move_file', {
    path: audioSource,
    new_path: audioTarget,
  });
  assert.equal(movedAudio.path, audioTarget.replace(/\\/g, '/'));
  assert.equal(derivedStore.hasRegisteredDerivedSource(audioSource), false);
  assert.equal(derivedStore.hasRegisteredDerivedSource(audioTarget), true);
  assert.equal(fs.existsSync(audioNote), false);

  const readMovedAudio = await callTool<{ content: string; format: string }>(base, token, 'read_file', { path: audioTarget });
  assert.equal(readMovedAudio.format, 'audio-derived-md');
  assert.match(readMovedAudio.content, /\[00:01\] Action item/);

  await callTool(base, token, 'delete_file', { path: audioTarget });
  assert.equal(derivedStore.hasRegisteredDerivedSource(audioTarget), false);
  assert.equal(fs.existsSync(derivedStore.derivedNoteFor(audioTarget)), false);
});
