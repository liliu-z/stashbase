import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import express from 'express';
import type { WebSocket } from 'ws';
import type { AgentServerEvent, AgentClientEvent } from '../../shared/agent-protocol.ts';
import { agentContinuityFrameSchema } from '../../shared/protocols/websocket/agent-session.ts';
import { openAgentSocket, reattachAgentSocket, type AgentRuntimeSocket } from '../agent-socket-continuity.ts';
import { createCloudAgentReference } from '../file-sync/agent-reference.ts';
import { HostedAgentBroker } from '../hosted-agent-broker.ts';
import { appDataRoot } from '../local-data.ts';
import { derivedNoteFor, registerDerivedSource } from '../derived-store.ts';
import { registerProjectFolderAsync } from '../folder.ts';
import { killPiSessionsForFolder, PiPanelSession, stopPiRuntime } from '../pi-agent.ts';
import { piHistoryActions } from '../pi-history.ts';
import { piShellEnvironmentHint } from '../pi-tools.ts';
import { MAX_AGENT_ATTACHMENT_BYTES } from '../agent-attachments.ts';
import { attachmentPdf } from './attachment-fixtures.ts';
import { mount as attachUploads } from '../routes/attach.ts';

class Panel extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  events: AgentServerEvent[] = [];

  send(raw: string) {
    const event = JSON.parse(raw) as AgentServerEvent;
    this.events.push(event);
    this.emit('event', event);
  }

  command(command: AgentClientEvent) { this.emit('message', Buffer.from(JSON.stringify(command))); }

  async wait<T extends AgentServerEvent['t']>(type: T, after = 0): Promise<Extract<AgentServerEvent, { t: T }>> {
    const existing = this.events.slice(after).find(event => event.t === type);
    if (existing) return existing as Extract<AgentServerEvent, { t: T }>;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('event', receive);
        reject(new Error(`Waiting for ${type}. Events: ${JSON.stringify(this.events.slice(after))}`));
      }, 8_000);
      const receive = (event: AgentServerEvent) => {
        if (event.t !== type) return;
        clearTimeout(timer);
        this.off('event', receive);
        resolve(event as Extract<AgentServerEvent, { t: T }>);
      };
      this.on('event', receive);
    });
  }

  close() {
    if (!this.readyState) return;
    this.readyState = 0;
    this.emit('close');
  }
}

class SocketLeg extends Panel {
  readonly frames: ReturnType<typeof agentContinuityFrameSchema.parse>[] = [];

  override send(raw: string) {
    const frame = agentContinuityFrameSchema.parse(JSON.parse(raw));
    this.frames.push(frame);
    if (frame.t === 'stream' && frame.event.t !== 'command-received') super.send(JSON.stringify(frame.event));
  }

  drop() {
    this.readyState = 0;
    this.emit('close', 1006);
  }

  transport() { return this as unknown as WebSocket; }
}

function response(delta: Record<string, unknown>, finish: string) {
  const envelope = { id: 'fixture-reply', model: 'fixture-model', object: 'chat.completion.chunk', created: 1 };
  return new Response([
    { ...envelope, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
    { ...envelope, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function interruption(partial: boolean) {
  const frames = partial ? [{ id: 'fixture-reply', choices: [{ index: 0,
    delta: { role: 'assistant', content: 'Partial reply retained' }, finish_reason: null }] }] : [];
  return new Response([
    ...frames,
    { error: { code: 'agent_provider_unavailable', message: 'Provider is overloaded.' } },
  ].map(value => `data: ${JSON.stringify(value)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('bundled Pi completes turns through StashBase tools, approvals, attachments, and history', { timeout: 60_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-project-'));
  const external = path.join(process.env.HOME!, '.env.fixture');
  fs.writeFileSync(external, 'AUTHORIZED_EXTERNAL_READ');
  fs.writeFileSync(path.join(project, 'AGENTS.md'), 'PROJECT_INSTRUCTIONS');
  const skill = path.join(project, '.agents', 'skills', 'fixture');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: fixture\ndescription: A writing fixture.\n---\nSKILL_FIXTURE_BODY');
  await registerProjectFolderAsync(project);
  const uploadApp = express();
  attachUploads(uploadApp);
  const uploader = uploadApp.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => uploader.once('listening', resolve));
  const uploaderAddress = uploader.address();
  assert.ok(uploaderAddress && typeof uploaderAddress === 'object');
  const batches = new Set<string>();
  t.after(async () => {
    uploader.closeAllConnections();
    await new Promise<void>(resolve => uploader.close(() => resolve()));
    for (const directory of batches) fs.rmSync(directory, { recursive: true, force: true });
  });
  const upload = async (name: string, bytes: Uint8Array) => {
    const form = new FormData();
    form.set('folder', project);
    form.set('files', new Blob([new Uint8Array(bytes)]), name);
    const reply = await fetch(`http://127.0.0.1:${uploaderAddress.port}/api/agent/attach`, { method: 'POST', body: form });
    assert.equal(reply.status, 200);
    const { files } = await reply.json() as { files: { path: string }[] };
    batches.add(path.dirname(files[0].path));
    return files[0].path;
  };
  const requests: Record<string, unknown>[] = [];
  let nextTool: { name: string; arguments: string } | undefined;
  let refuseMedia = false;
  let emptyReplies = 0;
  let interruptedReplies = 0;
  let partialReply = false;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'test-hosted-token', upstreamUrl: 'https://fixture.invalid/chat', clientVersion: () => 'test',
    fetch: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      if (refuseMedia) {
        refuseMedia = false;
        return Response.json({ code: 'agent_context_too_large', message: 'The Agent request exceeds the model context limit.' }, { status: 413 });
      }
      const tool = nextTool;
      nextTool = undefined;
      if (tool) return response({ tool_calls: [{ index: 0, id: `call_fixture_${requests.length}`, type: 'function', function: tool }] }, 'tool_calls');
      if (emptyReplies > 0) { emptyReplies--; return response({}, 'stop'); }
      if (interruptedReplies > 0) { interruptedReplies--; return interruption(partialReply); }
      return response({ content: 'Fixture reply' }, 'stop');
    },
  });
  const dependencies = {
    start: broker.start.bind(broker),
    channel: broker.runtime.bind(broker),
    begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker),
    diagnostic: broker.diagnostic.bind(broker),
    release: broker.releaseChannel.bind(broker),
    profiles: async () => [{ id: 'stashbase-agent-default', displayName: 'Fixture', version: 1, isDefault: true,
      contextTokenLimit: 128_000, outputTokenLimit: 8000 }],
  };
  const panel = new Panel();
  t.after(async () => { panel.close(); await broker.close(); });
  new PiPanelSession(panel as unknown as AgentRuntimeSocket, { folder: project, windowId: 'fixture', access: 'auto' }, dependencies);
  await panel.wait('ready');
  const session = await panel.wait('session-id');
  assert.equal(requests.length, 0);
  panel.command({ t: 'prompt', text: 'Fixture opening prompt', titleHint: 'Remembered chat' });
  assert.equal((await panel.wait('turn-end')).isError, false);
  assert.match(JSON.stringify(requests[0]), /PROJECT_INSTRUCTIONS/);
  assert.match(JSON.stringify(requests[0]), /A writing fixture/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /SKILL_FIXTURE_BODY/);
  assert.match(JSON.stringify(requests[0]), /stashbase_read_file/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /"name":"stashbase_write_file"/);
  const requestTools = (requests[0].tools as Array<{ function?: { name?: string; description?: string } }> | undefined) ?? [];
  const toolDesc = (name: string) => requestTools.find(tool => tool.function?.name === name)?.function?.description ?? '';
  const bashTool = toolDesc('bash');
  assert.match(bashTool, /stashbase_move_file/);
  assert.match(bashTool, /stashbase_delete_file/);
  assert.ok(bashTool.includes(piShellEnvironmentHint()));
  assert.match(toolDesc('write'), /stashbase_create_interactive_note/);
  assert.match(toolDesc('stashbase_search_project'), /stashbase_read_file/);
  assert.doesNotMatch(toolDesc('stashbase_search_project'), /list_projects/);
  assert.doesNotMatch(toolDesc('stashbase_read_file'), /list_directory|baseVersion/);
  assert.match(piShellEnvironmentHint('darwin'), /macOS.*BSD.*sed -i ''/u);
  assert.match(piShellEnvironmentHint('linux'), /Linux.*edit/u);
  assert.match(piShellEnvironmentHint('win32'), /Windows.*PowerShell/u);
  assert.match(JSON.stringify(panel.events), /Fixture reply/);
  assert.equal(requests[0].tool_choice, undefined);

  const offset = panel.events.length;
  nextTool = { name: 'read', arguments: JSON.stringify({ path: external }) };
  panel.command({ t: 'prompt', text: 'Read this external reference' });
  const permission = await panel.wait('permission', offset);
  assert.equal(permission.name, 'Read');
  assert.equal(requests.length, 2);
  panel.command({ t: 'permission-reply', id: permission.id, allow: true });
  assert.equal((await panel.wait('turn-end', offset)).isError, false);
  assert.match(JSON.stringify(requests.at(-1)), /AUTHORIZED_EXTERNAL_READ/);

  const note = path.join(project, 'draft.md');
  nextTool = { name: 'write', arguments: JSON.stringify({ path: note, content: '# Revised source' }) };
  const editOffset = panel.events.length;
  panel.command({ t: 'prompt', text: 'Write the draft' });
  assert.equal((await panel.wait('turn-end', editOffset)).isError, false);
  assert.equal(fs.readFileSync(note, 'utf8'), '# Revised source');
  assert.equal(panel.events.slice(editOffset).some(event => event.t === 'permission'), false);

  const retryOffset = panel.events.length;
  const retryCalls = requests.length;
  nextTool = { name: 'write', arguments: JSON.stringify({ path: note, content: '# Kept after interruption' }) };
  emptyReplies = 1;
  interruptedReplies = 1;
  panel.command({ t: 'prompt', text: 'Keep the completed file change' });
  assert.equal((await panel.wait('turn-end', retryOffset)).isError, true);
  assert.equal(requests.length - retryCalls, 3, 'empty and interrupted responses share one retry');
  assert.equal(panel.events.slice(retryOffset).filter(event => event.t === 'tool-result').length, 1);
  assert.equal(fs.readFileSync(note, 'utf8'), '# Kept after interruption');
  assert.match((await panel.wait('error', retryOffset)).message, /response was interrupted/);
  assert.deepEqual(requests.at(-2), requests.at(-1), 'model retry preserves the tool result and context');

  const partialOffset = panel.events.length;
  const partialCalls = requests.length;
  interruptedReplies = 1;
  partialReply = true;
  panel.command({ t: 'prompt', text: 'Exercise a partial model response' });
  assert.equal((await panel.wait('turn-end', partialOffset)).isError, true);
  assert.equal(requests.length - partialCalls, 1, 'never replay a partial response');
  assert.match(JSON.stringify(panel.events.slice(partialOffset)), /Partial reply retained/);
  assert.match((await panel.wait('error', partialOffset)).message, /response was interrupted/);
  partialReply = false;

  panel.command({ t: 'set-mode', mode: 'turbo' });
  nextTool = { name: 'write', arguments: JSON.stringify({ path: note, content: '# Revised in Turbo' }) };
  const turboOffset = panel.events.length;
  panel.command({ t: 'prompt', text: 'Revise the draft in Turbo' });
  assert.equal((await panel.wait('turn-end', turboOffset)).isError, false);
  assert.equal(fs.readFileSync(note, 'utf8'), '# Revised in Turbo');
  assert.equal(panel.events.slice(turboOffset).some(event => event.t === 'permission'), false);

  // Enough history to make native compaction possible after the media was
  // successfully read. The current broker permits this recovery.
  for (let i = 0; i < 4; i++) {
    const offset = panel.events.length;
    panel.command({ t: 'prompt', text: `Earlier source passage ${i}: ${'Earlier writing context. '.repeat(1400)}` });
    assert.equal((await panel.wait('turn-end', offset)).isError, false);
  }

  const pdfBytes = Buffer.from('%PDF-1.4\nFixture PDF');
  const pdf = await upload('report.pdf', pdfBytes);
  const image = await upload('diagram.png', fs.readFileSync('build/icons/16x16.png'));
  const mediaOffset = panel.events.length;
  panel.command({ t: 'prompt', text: 'Read these two files', attachments: [pdf, image] });
  assert.equal((await panel.wait('turn-end', mediaOffset)).isError, false);
  const wire = JSON.stringify(requests.at(-1));
  assert.ok(wire.includes(`data:application/pdf;base64,${pdfBytes.toString('base64')}`));
  assert.ok(wire.includes('data:image/png;base64,'));
  assert.doesNotMatch(wire, /StashBase attachment reference/);

  const readMediaOffset = panel.events.length;
  const readMediaCalls = requests.length;
  refuseMedia = true;
  panel.command({ t: 'prompt', text: 'Continue after the files were successfully read.' });
  assert.equal((await panel.wait('turn-end', readMediaOffset)).isError, false);
  assert.equal(requests.length - readMediaCalls, 3, 'already answered media can be recovered through text summaries');
  assert.match(JSON.stringify(requests[readMediaCalls + 1]), /Earlier source passage/);
  assert.match(JSON.stringify(requests[readMediaCalls + 2]), /Continue after the files were successfully read/);

  const refusalOffset = panel.events.length;
  const refusedCalls = requests.length;
  refuseMedia = true;
  // This refused prompt exceeds the local compaction threshold. A text-only
  // follow-up still carries the historical files; preflight compaction must
  // not discard them before the model receives that follow-up.
  panel.command({ t: 'prompt', text: `Read the report again. ${'Additional draft context. '.repeat(21_000)}`, attachments: [pdf] });
  const refusalError = await panel.wait('error', refusalOffset);
  assert.match(refusalError.message, /new chat with the files/i);
  assert.doesNotMatch(refusalError.message, /^422:|stashbase_hosted_error/);
  assert.deepEqual(refusalError.failure, { kind: 'context-too-large' });
  assert.equal((await panel.wait('turn-end', refusalOffset)).isError, true);
  assert.equal(requests.length - refusedCalls, 1);

  const historicalRefusal = panel.events.length;
  const historicalCalls = requests.length;
  refuseMedia = true;
  panel.command({ t: 'prompt', text: 'Please retry reading those files' });
  assert.equal((await panel.wait('turn-end', historicalRefusal)).isError, true);
  const historicalError = await panel.wait('error', historicalRefusal);
  assert.match(historicalError.message, /new chat with the files/i);
  assert.doesNotMatch(historicalError.message, /^422:|stashbase_hosted_error/);
  assert.deepEqual(historicalError.failure, { kind: 'context-too-large' });
  assert.equal(requests.length - historicalCalls, 1);
  const historicalWire = JSON.stringify(requests.at(-1));
  assert.ok(historicalWire.includes(`data:application/pdf;base64,${pdfBytes.toString('base64')}`));
  assert.ok(historicalWire.includes('data:image/png;base64,'));

  panel.command({ t: 'set-mode', mode: 'auto' });
  nextTool = { name: 'read', arguments: JSON.stringify({ path: external }) };
  const interrupted = panel.events.length;
  panel.command({ t: 'prompt', text: 'Check a reference' });
  const stale = await panel.wait('permission', interrupted);
  panel.command({ t: 'interrupt' });
  assert.equal((await panel.wait('turn-end', interrupted)).isError, false);
  panel.command({ t: 'permission-reply', id: stale.id, allow: true });
  const again = panel.events.length;
  panel.command({ t: 'prompt', text: 'Continue normally' });
  assert.equal((await panel.wait('turn-end', again)).isError, false);

  const history = piHistoryActions();
  assert.equal((await history.list(project)).length, 1);
  const messages = await history.messages(session.id, project);
  assert.match(JSON.stringify(messages), /Fixture opening prompt/);
  assert.match(JSON.stringify(messages), /AUTHORIZED_EXTERNAL_READ/);
  assert.match(JSON.stringify(messages), /report\.pdf/);
  assert.doesNotMatch(JSON.stringify(messages), /StashBase attachment reference/);
  await assert.rejects(history.messages(session.id, path.dirname(project)), /does not belong/);
  const duplicate = new Panel();
  new PiPanelSession(duplicate as unknown as AgentRuntimeSocket,
    { folder: project, windowId: 'other-window', resume: session.id }, dependencies);
  assert.match((await duplicate.wait('error')).message, /already open/);
  const renamed = panel.events.length;
  await history.rename(session.id, 'Manually renamed', project);
  assert.equal((await panel.wait('session-title', renamed)).title, 'Manually renamed');
  await history.remove(session.id, project);
  assert.equal(panel.readyState, 0);
  assert.deepEqual(await history.list(project), []);
});

test('OpenCode import is resumable and preserves the app-facing id across retries', async () => {
  const root = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-history-'));
  const previous = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = root;
  try {
    const folder = path.join(root, 'project');
    fs.mkdirSync(folder);
    const source = path.join(appDataRoot(), 'opencode', 'data', 'opencode', 'opencode.db');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    const store = new DatabaseSync(source);
    const id = 'ses_fixture';
    store.exec(`
      CREATE TABLE session (id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER, summary_diffs TEXT);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, data TEXT);
    `);
    store.prepare('INSERT INTO session VALUES (?, ?, ?, 1, 2, NULL)').run(id, folder, 'Existing chat');
    store.prepare('INSERT INTO message VALUES (?, ?, 1, ?)').run('msg_1', id, JSON.stringify({ role: 'user' }));
    store.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('part_1', 'msg_1', id, JSON.stringify({ type: 'text', text: 'Existing prompt' }));
    store.close();

    const actions = piHistoryActions();
    const [one, two] = await Promise.all([actions.list(folder), actions.list(folder)]);
    assert.deepEqual(one, two);
    assert.deepEqual(one, [{ id, title: 'Existing chat', lastModified: 2, cwd: folder, hasContent: true }]);
    assert.match(JSON.stringify(await actions.messages(id, folder)), /Existing prompt/);
    await actions.remove(id, folder);
    assert.deepEqual(await actions.list(folder), []);
    assert.ok(fs.existsSync(source));
  } finally {
    if (previous === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previous;
  }
});

test('Pi recovers text context overflow and stops a failed or cancelled compaction', { timeout: 120_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-context-'));
  await registerProjectFolderAsync(project);
  const requests: Record<string, unknown>[] = [];
  let refuse = 0;
  let waitForSummary: (() => void) | undefined;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'test-hosted-token',
    upstreamUrl: 'https://fixture.invalid/chat',
    clientVersion: () => 'test',
    fetch: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      if (refuse > 0) {
        refuse--;
        return Response.json({ code: 'agent_context_too_large', message: 'The Agent request exceeds the model context limit.' }, { status: 413 });
      }
      if (waitForSummary) {
        const started = waitForSummary;
        waitForSummary = undefined;
        started();
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) reject(signal.reason);
          else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return response({ content: 'Fixture summary or reply' }, 'stop');
    },
  });
  const panel = new Panel();
  t.after(async () => { panel.close(); await broker.close(); });
  new PiPanelSession(panel as unknown as AgentRuntimeSocket, { folder: project, windowId: 'context-fixture' }, {
    start: broker.start.bind(broker), channel: broker.runtime.bind(broker), begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker), diagnostic: broker.diagnostic.bind(broker),
    release: broker.releaseChannel.bind(broker),
    profiles: async () => [{ id: 'stashbase-agent-default', displayName: 'Fixture', version: 1, isDefault: true,
      contextTokenLimit: 128_000, outputTokenLimit: 8000 }],
  });
  await panel.wait('ready');
  const { id } = await panel.wait('session-id');
  const history = piHistoryActions();
  const fill = async () => {
    for (let i = 0; i < 4; i++) {
      const offset = panel.events.length;
      panel.command({ t: 'prompt', text: `Prior draft passage ${i}: ${'Prior text about writing. '.repeat(1400)}` });
      assert.equal((await panel.wait('turn-end', offset)).isError, false);
    }
  };
  await fill();
  const recoveryOffset = panel.events.length;
  const recoveryCalls = requests.length;
  refuse = 1;
  panel.command({ t: 'prompt', text: 'Continue the current draft after compaction.' });
  assert.equal((await panel.wait('turn-end', recoveryOffset)).isError, false, JSON.stringify(panel.events.slice(recoveryOffset)));
  assert.equal(requests.length - recoveryCalls, 3);
  assert.match(JSON.stringify(requests[recoveryCalls + 1]), /Prior draft passage 0/);
  assert.match(JSON.stringify(requests[recoveryCalls + 2]), /Continue the current draft after compaction/);
  assert.equal(panel.events.slice(recoveryOffset).filter(event => event.t === 'turn-end').length, 1);
  assert.equal(panel.events.slice(recoveryOffset).some(event => event.t === 'error'), false);
  assert.match(JSON.stringify(await history.messages(id, project)), /Prior draft passage 0/, 'compaction keeps original history');

  await fill();
  const failureOffset = panel.events.length;
  const failureCalls = requests.length;
  refuse = 2;
  panel.command({ t: 'prompt', text: 'Stop if the summary also fails.' });
  assert.equal((await panel.wait('turn-end', failureOffset)).isError, true);
  assert.equal(requests.length - failureCalls, 2);
  assert.equal(panel.events.slice(failureOffset).filter(event => event.t === 'turn-end').length, 1);
  assert.match((await panel.wait('error', failureOffset)).message, /context/i);

  await fill();
  const cancellationOffset = panel.events.length;
  const cancellationCalls = requests.length;
  refuse = 1;
  const enteredSummary = new Promise<void>(resolve => { waitForSummary = resolve; });
  panel.command({ t: 'prompt', text: 'Stop during summary generation.' });
  await enteredSummary;
  panel.command({ t: 'interrupt' });
  assert.equal((await panel.wait('turn-end', cancellationOffset)).isError, false);
  assert.equal(requests.length - cancellationCalls, 2);
  assert.equal(panel.events.slice(cancellationOffset).some(event => event.t === 'error'), false);
  const followup = panel.events.length;
  panel.command({ t: 'prompt', text: 'Continue normally after Stop.' });
  assert.equal((await panel.wait('turn-end', followup)).isError, false);
});

test('Pi continues across socket loss, ignores an overlapping duplicate, and retires a removed scope', { timeout: 60_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-continuity-'));
  await registerProjectFolderAsync(project);
  let calls = 0;
  let endStream: () => void = () => {};
  let enteredDispatch: () => void = () => {};
  let aborted = false;
  const dispatchStarted = new Promise<void>(resolve => { enteredDispatch = resolve; });
  const broker = new HostedAgentBroker({
    accessToken: async () => 'test-hosted-token',
    upstreamUrl: 'https://fixture.invalid/chat',
    clientVersion: () => 'test',
    fetch: async (_input, init) => {
      calls++;
      if (calls === 1) {
        const encode = (delta: Record<string, unknown>, finish: string | null) => Buffer.from(
          `data: ${JSON.stringify({ id: 'fixture-reply', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(encode({ role: 'assistant', content: 'Before disconnect. ' }, null));
            endStream = () => {
              controller.enqueue(encode({ content: 'After disconnect.' }, null));
              controller.enqueue(encode({}, 'stop'));
              controller.enqueue(Buffer.from('data: [DONE]\n\n'));
              controller.close();
            };
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      }
      enteredDispatch();
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const cancel = () => { aborted = true; reject(signal?.reason); };
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel, { once: true });
      });
    },
  });
  const binding = { folder: project, windowId: 'continuity-fixture', agent: 'stashbase' };
  const first = new SocketLeg();
  const next = new SocketLeg();
  t.after(async () => { killPiSessionsForFolder(project); first.close(); next.close(); await broker.close(); });
  const runtime = openAgentSocket(first.transport(), binding);
  new PiPanelSession(runtime, { folder: project, windowId: binding.windowId, access: 'auto' }, {
    start: broker.start.bind(broker), channel: broker.runtime.bind(broker), begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker), diagnostic: broker.diagnostic.bind(broker), release: broker.releaseChannel.bind(broker),
    profiles: async () => [{ id: 'stashbase-agent-default', displayName: 'Fixture', version: 1,
      isDefault: true, contextTokenLimit: 128_000, outputTokenLimit: 8000 }],
  });
  await first.wait('ready');
  const { id } = await first.wait('session-id');
  const ticket = first.frames.find(frame => frame.t === 'connection-ticket');
  assert.ok(ticket);
  const prompt = { t: 'prompt' as const, text: 'One continuity prompt', telemetryTurnId: randomUUID() };
  first.command(prompt);
  first.command(prompt);
  assert.equal((await first.wait('text')).delta, 'Before disconnect. ');
  const cursor = first.frames.at(-1);
  assert.ok(cursor?.t === 'stream');
  first.drop();
  endStream();
  const history = piHistoryActions();
  const waitUntil = Date.now() + 8000;
  while (Date.now() < waitUntil && !JSON.stringify(await history.messages(id, project)).includes('After disconnect.')) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  reattachAgentSocket(next.transport(), binding, { ticket: ticket.ticket, after: cursor.sequence });
  const reattached = next.frames[0];
  assert.ok(reattached?.t === 'reattached');
  assert.equal(reattached.receivedTurnId, prompt.telemetryTurnId);
  assert.ok(reattached.through > cursor.sequence, 'a disconnected native turn must retain its output for replay');
  assert.equal((await next.wait('turn-end')).isError, false);
  assert.match(JSON.stringify(next.events), /After disconnect\./);
  assert.equal(next.events.some(event => event.t === 'turn-start'), false);
  assert.equal(calls, 1);
  const userMessages = (await history.messages(id, project)).filter(block =>
    typeof block === 'object' && block !== null && 'kind' in block && block.kind === 'user');
  assert.equal(userMessages.length, 1);

  first.command({ t: 'prompt', text: 'A stale socket must never send this' });
  const retirementOffset = next.events.length;
  next.command({ t: 'prompt', text: 'Retire during an active model call' });
  await dispatchStarted;
  killPiSessionsForFolder(project);
  const exit = await next.wait('exit', retirementOffset);
  assert.ok('reason' in exit);
  assert.equal(exit.reason, 'scope-removed');
  assert.equal(next.readyState, 0);
  assert.equal(aborted, true);
  assert.equal(calls, 2);
  const expired = new SocketLeg();
  reattachAgentSocket(expired.transport(), binding, { ticket: ticket.ticket, after: cursor.sequence });
  assert.equal(expired.frames[0]?.t, 'reconnect-expired');
  assert.equal(expired.readyState, 0);
  assert.doesNotMatch(JSON.stringify(await history.messages(id, project)), /A stale socket must never send this/);
});

test('Pi native Read sends bounded PDFs through the hosted gateway and retains them across resume', { timeout: 60_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-pdf-read-'));
  const projectFile = path.join(project, 'source.pdf');
  const externalFile = path.join(process.env.HOME!, '.env.pdf');
  const invalidFile = path.join(project, 'invalid.pdf');
  const largeFile = path.join(project, 'large.pdf');
  const projectBytes = attachmentPdf();
  const externalBytes = Buffer.concat([attachmentPdf(), Buffer.from('% External fixture\n')]);
  fs.writeFileSync(projectFile, projectBytes);
  fs.writeFileSync(externalFile, externalBytes);
  fs.writeFileSync(invalidFile, 'Invalid PDF');
  fs.writeFileSync(largeFile, '%PDF-1.4\n');
  fs.truncateSync(largeFile, MAX_AGENT_ATTACHMENT_BYTES + 1);
  await registerProjectFolderAsync(project);
  const requests: Record<string, unknown>[] = [];
  let nextFile: string | undefined;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'test-hosted-token',
    upstreamUrl: 'https://fixture.invalid/chat',
    clientVersion: () => 'test',
    fetch: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const file = nextFile;
      nextFile = undefined;
      return file ? response({ tool_calls: [{ index: 0, id: `pdf_${requests.length}`, type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: file }) } }] }, 'tool_calls')
        : response({ content: 'Fixture PDF reply' }, 'stop');
    },
  });
  const dependencies = {
    start: broker.start.bind(broker), channel: broker.runtime.bind(broker), begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker), diagnostic: broker.diagnostic.bind(broker), release: broker.releaseChannel.bind(broker),
    profiles: async () => [{ id: 'stashbase-agent-default', displayName: 'Fixture', version: 1,
      isDefault: true, contextTokenLimit: 128_000, outputTokenLimit: 8000 }],
  };
  const panel = new Panel();
  const resumed = new Panel();
  t.after(async () => { panel.close(); resumed.close(); await stopPiRuntime(); await broker.close(); });
  new PiPanelSession(panel as unknown as AgentRuntimeSocket, { folder: project, windowId: 'pdf-fixture', access: 'auto' }, dependencies);
  await panel.wait('ready');
  const { id } = await panel.wait('session-id');
  const read = async (file: string, allow?: boolean) => {
    const offset = panel.events.length;
    const calls = requests.length;
    nextFile = file;
    panel.command({ t: 'prompt', text: `Read ${path.basename(file)}` });
    if (allow !== undefined) {
      const card = await panel.wait('permission', offset);
      assert.equal(card.name, 'Read');
      assert.equal(card.input.path, fs.realpathSync.native(file));
      panel.command({ t: 'permission-reply', id: card.id, allow });
    }
    const result = await panel.wait('tool-result', offset);
    assert.equal((await panel.wait('turn-end', offset)).isError, false);
    assert.equal(requests.length - calls, 2);
    return result;
  };
  const pdfUrls = (request: Record<string, unknown>) => {
    const messages = request.messages as { content?: { type: string; image_url?: { url: string } }[] | string }[];
    return messages.flatMap(message => Array.isArray(message.content)
      ? message.content.flatMap(part => part.type === 'image_url' && part.image_url?.url.startsWith('data:application/pdf;base64,') ? [part.image_url.url] : [])
      : []);
  };
  const projectUrl = `data:application/pdf;base64,${projectBytes.toString('base64')}`;
  const externalUrl = `data:application/pdf;base64,${externalBytes.toString('base64')}`;
  assert.match((await read(projectFile)).content, /Read PDF file: source\.pdf/);
  assert.deepEqual(pdfUrls(requests.at(-1)!), [projectUrl]);

  assert.equal((await read(externalFile, false)).isError, true);
  assert.deepEqual(pdfUrls(requests.at(-1)!), [projectUrl], 'denial must not provide external bytes');
  assert.match((await read(externalFile, true)).content, /Read PDF file: \.env\.pdf/);
  assert.deepEqual(pdfUrls(requests.at(-1)!), [projectUrl, externalUrl]);
  assert.match((await read(invalidFile)).content, /recognized PDF header/);
  assert.match((await read(largeFile)).content, /8 MiB attachment limit/);
  assert.deepEqual(pdfUrls(requests.at(-1)!), [projectUrl, externalUrl]);
  const history = piHistoryActions();
  const transcript = JSON.stringify(await history.messages(id, project));
  assert.match(transcript, /Read PDF file: source\.pdf/);
  assert.doesNotMatch(transcript, /data:application\/pdf|StashBase attachment reference|JVBERi0/);
  assert.doesNotMatch(JSON.stringify(panel.events), /data:application\/pdf|StashBase attachment reference|JVBERi0/);
  panel.close();
  await stopPiRuntime();
  new PiPanelSession(resumed as unknown as AgentRuntimeSocket, { folder: project, windowId: 'pdf-resume', access: 'auto', resume: id }, dependencies);
  await resumed.wait('ready');
  resumed.command({ t: 'prompt', text: 'Refer back to the two PDFs already read.' });
  assert.equal((await resumed.wait('turn-end')).isError, false);
  assert.deepEqual(pdfUrls(requests.at(-1)!), [projectUrl, externalUrl]);
});

test('Pi resumes cleanly after a mid-turn interruption without sending consecutive user messages', async (t) => {
  const project = fs.mkdtempSync(path.join(appDataRoot(), 'pi-interrupt-resume-'));
  await registerProjectFolderAsync(project);
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));

  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  let releaseBlockedRequest!: () => void;
  let markBlockedStarted!: () => void;
  const blockedStarted = new Promise<void>((resolve) => { markBlockedStarted = resolve; });
  let blockNext = false;

  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture-token',
    upstreamUrl: 'https://gateway.invalid/v1/agent/chat/completions',
    clientVersion: () => 'fixture',
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: unknown }> };
      requests.push(body);
      // Enforce strict alternating user/assistant roles just like the hosted gateway.
      for (let i = 1; i < body.messages.length; i++) {
        if (body.messages[i]?.role === 'user' && body.messages[i - 1]?.role === 'user') {
          return Response.json(
            { error: { code: 'agent_provider_rejected', message: 'The Agent model provider rejected the request.' } },
            { status: 422 },
          );
        }
      }
      if (blockNext) {
        blockNext = false;
        markBlockedStarted();
        return new Promise<Response>((_resolve, reject) => {
          releaseBlockedRequest = () => reject(new Error('interrupted'));
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return response({ content: `Reply #${requests.length}` }, 'stop');
    },
  });
  const dependencies = {
    start: broker.start.bind(broker), channel: broker.runtime.bind(broker), begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker), diagnostic: broker.diagnostic.bind(broker), release: broker.releaseChannel.bind(broker),
    profiles: async () => [{ id: 'stashbase-agent-default', displayName: 'Fixture', version: 1,
      isDefault: true, contextTokenLimit: 128_000, outputTokenLimit: 8000 }],
  };
  const first = new Panel();
  const resumed = new Panel();
  t.after(async () => {
    releaseBlockedRequest?.();
    first.close();
    resumed.close();
    await stopPiRuntime();
    await broker.close();
  });

  new PiPanelSession(first as unknown as AgentRuntimeSocket, { folder: project, windowId: 'interrupt-1', access: 'auto' }, dependencies);
  await first.wait('ready');
  const { id } = await first.wait('session-id');

  // Turn 1 succeeds normally.
  first.command({ t: 'prompt', text: 'First question' });
  assert.equal((await first.wait('turn-end')).isError, false);

  // Turn 2 is interrupted mid-flight by app/server shutdown (leaves an aborted assistant entry).
  blockNext = true;
  first.command({ t: 'prompt', text: 'Interrupted question' });
  await blockedStarted;
  await stopPiRuntime();
  first.close();

  // Resuming the same session and sending a follow-up must coalesce the consecutive user turns and succeed.
  new PiPanelSession(resumed as unknown as AgentRuntimeSocket, { folder: project, windowId: 'interrupt-2', access: 'auto', resume: id }, dependencies);
  await resumed.wait('ready');
  const offset = resumed.events.length;
  resumed.command({ t: 'prompt', text: 'Follow-up after restart' });
  const ended = await resumed.wait('turn-end', offset);
  assert.equal(ended.isError, false);

  const lastRequest = requests.at(-1)!;
  const roles = lastRequest.messages.map(message => message.role);
  for (let i = 1; i < roles.length; i++) {
    assert.notEqual(roles[i] === 'user' && roles[i - 1] === 'user', true, `unexpected consecutive user roles: ${roles.join(',')}`);
  }
  const lastUser = lastRequest.messages.at(-1)!;
  assert.match(JSON.stringify(lastUser.content), /Interrupted question/);
  assert.match(JSON.stringify(lastUser.content), /Follow-up after restart/);
});

test('Pi redirects ready project PDFs, recovers from length-stop after toolResult PDFs without deadlocking Turn 5, and keeps clean paths and PNG reads', { timeout: 120_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-guardrails-'));
  await registerProjectFolderAsync(project);
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));

  const readyPdf = path.join(project, 'ready.pdf');
  const pendingPdf = path.join(project, 'pending.pdf');
  const noteFile = path.join(project, 'draft.md');
  const pngFile = path.join(project, 'icon.png');
  fs.writeFileSync(readyPdf, attachmentPdf());
  fs.writeFileSync(pendingPdf, attachmentPdf());
  fs.copyFileSync('build/icons/16x16.png', pngFile);

  // Mark readyPdf as having current prepared Markdown on disk.
  fs.utimesSync(readyPdf, 100, 100);
  registerDerivedSource(readyPdf);
  const derived = derivedNoteFor(readyPdf);
  fs.mkdirSync(path.dirname(derived), { recursive: true });
  fs.writeFileSync(derived, '# Ready PDF\n\nPrepared text.\n\n<!-- stashbase-pdf-conversion: complete -->\n');

  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  let script: Array<() => Response> = [];
  const sseWithUsage = (
    delta: Record<string, unknown>,
    finish: string,
    usage: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } },
  ) => new Response([
    `data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`,
    'data: [DONE]\n\n',
  ].join(''), { headers: { 'content-type': 'text/event-stream' } });

  const broker = new HostedAgentBroker({
    accessToken: async () => 'test-hosted-token',
    upstreamUrl: 'https://fixture.invalid/chat',
    clientVersion: () => 'test',
    fetch: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const next = script.shift();
      return next ? next() : response({ content: 'Default reply' }, 'stop');
    },
  });
  const panel = new Panel();
  t.after(async () => { panel.close(); await stopPiRuntime(); await broker.close(); });
  new PiPanelSession(panel as unknown as AgentRuntimeSocket, { folder: project, windowId: 'guardrails-fixture', access: 'auto' }, {
    start: broker.start.bind(broker), channel: broker.runtime.bind(broker), begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker), diagnostic: broker.diagnostic.bind(broker), release: broker.releaseChannel.bind(broker),
    profiles: async () => [{ id: 'stashbase-agent-default', displayName: 'Fixture', version: 1, isDefault: true,
      contextTokenLimit: 128_000, outputTokenLimit: 8_000 }],
  });
  await panel.wait('ready');

  // 1. Native `write` does not leak file:/// URLs, and native `read` reads PNG cleanly with autoResizeImages: false.
  const writeOffset = panel.events.length;
  script = [
    () => response({ tool_calls: [
      { index: 0, id: 'w1', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: noteFile, content: 'Hello\n' }) } },
      { index: 1, id: 'img1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: pngFile }) } },
    ] }, 'tool_calls'),
    () => response({ content: 'Wrote file and inspected image.' }, 'stop'),
  ];
  panel.command({ t: 'prompt', text: 'Write draft and inspect icon.' });
  assert.equal((await panel.wait('turn-end', writeOffset)).isError, false);
  const writeResult = panel.events.slice(writeOffset).find(e => e.t === 'tool-result' && e.id === 'w1');
  const imgResult = panel.events.slice(writeOffset).find(e => e.t === 'tool-result' && e.id === 'img1');
  assert.ok(writeResult && writeResult.t === 'tool-result');
  assert.doesNotMatch(writeResult.content, /file:\/\//i, 'tool output must show native path, not file:// URL');
  assert.ok(imgResult && imgResult.t === 'tool-result' && !imgResult.isError);
  assert.match(imgResult.content, /Read image file \[image\/png\]/);

  // 2. Ready project PDF redirects native `read` on first attempt, then allows explicit second visual read.
  const redirectOffset = panel.events.length;
  script = [
    () => response({ tool_calls: [{ index: 0, id: 'r1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: readyPdf }) } }] }, 'tool_calls'),
    () => response({ tool_calls: [{ index: 0, id: 'r2', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: readyPdf }) } }] }, 'tool_calls'),
    () => response({ content: 'Read ready PDF visually on second attempt.' }, 'stop'),
  ];
  panel.command({ t: 'prompt', text: 'Read ready.pdf' });
  assert.equal((await panel.wait('turn-end', redirectOffset)).isError, false);
  const firstRead = panel.events.slice(redirectOffset).find(e => e.t === 'tool-result' && e.id === 'r1');
  const secondRead = panel.events.slice(redirectOffset).find(e => e.t === 'tool-result' && e.id === 'r2');
  assert.ok(firstRead && firstRead.t === 'tool-result' && firstRead.isError);
  assert.match(firstRead.content, /StashBase has extracted Markdown ready for this PDF.*stashbase_read_file/);
  assert.ok(secondRead && secondRead.t === 'tool-result' && !secondRead.isError);
  assert.match(secondRead.content, /Read PDF file: ready\.pdf/);

  // 3. Replicate incident: toolResult PDF followed by length stop (input=190k, output=1) must strip PDF, compact, and recover without deadlocking.
  for (let i = 0; i < 3; i++) {
    const fillOffset = panel.events.length;
    script = [() => response({ content: `Filled turn ${i}` }, 'stop')];
    panel.command({ t: 'prompt', text: `Draft context ${i}: ${'Long tender analysis text. '.repeat(1400)}` });
    assert.equal((await panel.wait('turn-end', fillOffset)).isError, false);
  }
  const incidentOffset = panel.events.length;
  const incidentReqStart = requests.length;
  script = [
    () => response({ tool_calls: [{ index: 0, id: 'p_pdf', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: pendingPdf }) } }] }, 'tool_calls'),
    // Simulate context-exhausted `length` stop with 1 output token right after the PDF toolResult!
    () => sseWithUsage({ content: ' ' }, 'length', { prompt_tokens: 190_000, completion_tokens: 1 }),
    // Overflow compaction summarization succeeds:
    () => response({ content: 'Compacted summary of earlier tender work.' }, 'stop'),
    // Retried model call succeeds with the PDF stripped from context:
    () => response({ content: 'Recovered cleanly after stripping oversized tool PDF.' }, 'stop'),
  ];
  panel.command({ t: 'prompt', text: 'Inspect pending.pdf now.' });
  const incidentEnd = await panel.wait('turn-end', incidentOffset);
  assert.equal(incidentEnd.isError, false, JSON.stringify(panel.events.slice(incidentOffset)));
  assert.equal(requests.length - incidentReqStart, 4);
  const finalRequestJson = JSON.stringify(requests.at(-1));
  assert.doesNotMatch(finalRequestJson, /data:application\/pdf;base64,/, 'overflow recovery must strip toolResult PDF binaries');
  assert.ok(panel.events.slice(incidentOffset).some(e => e.t === 'notice' && /context limit was reached/i.test(e.message)));

  // 4. Follow-up Turn 5 works normally (no deadlock) and threshold compaction emits a notice once enough post-compaction history exists.
  for (let i = 0; i < 3; i++) {
    const postOffset = panel.events.length;
    script = [() => response({ content: `Post-recovery turn ${i}` }, 'stop')];
    panel.command({ t: 'prompt', text: `Follow-up context ${i}: ${'Continued writing draft. '.repeat(1400)}` });
    assert.equal((await panel.wait('turn-end', postOffset)).isError, false);
  }
  const turn5Offset = panel.events.length;
  script = [
    () => sseWithUsage({ content: 'Turn 5 succeeded with high usage.' }, 'stop', { prompt_tokens: 120_000, completion_tokens: 200 }),
    // Threshold compaction after Turn 5:
    () => response({ content: 'Threshold compaction summary.' }, 'stop'),
  ];
  panel.command({ t: 'prompt', text: 'Continue with Turn 5.' });
  assert.equal((await panel.wait('turn-end', turn5Offset)).isError, false);
  assert.ok(
    panel.events.slice(turn5Offset).some(e => e.t === 'notice' && /Compacting conversation history/i.test(e.message)),
    'threshold compaction should emit user-visible notice',
  );
});

test('Pi binds its broker channel to the session project so Cloud Agent references resolve only for that project', { timeout: 30_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-cloud-ref-'));
  const otherProject = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-cloud-other-'));
  await registerProjectFolderAsync(project);
  await registerProjectFolderAsync(otherProject);

  const requests: Record<string, unknown>[] = [];
  const broker = new HostedAgentBroker({
    accessToken: async () => 'test-hosted-token',
    upstreamUrl: 'https://fixture.invalid/chat',
    clientVersion: () => 'test',
    fetch: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return response({ content: 'Cloud reference read.' }, 'stop');
    },
  });
  const panel = new Panel();
  t.after(async () => { panel.close(); await stopPiRuntime(); await broker.close(); });
  new PiPanelSession(panel as unknown as AgentRuntimeSocket, { folder: project, windowId: 'cloud-ref-fixture', access: 'auto' }, {
    start: broker.start.bind(broker),
    channel: broker.runtime.bind(broker),
    begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker),
    diagnostic: broker.diagnostic.bind(broker),
    release: broker.releaseChannel.bind(broker),
    profiles: async () => [{ id: 'stashbase-agent-default', displayName: 'Fixture', version: 1, isDefault: true,
      contextTokenLimit: 128_000, outputTokenLimit: 8_000 }],
  });
  await panel.wait('ready');

  // 1. A Cloud Agent reference issued for this session's project resolves in the broker.
  let ownReads = 0;
  const ownRef = createCloudAgentReference(project, async () => {
    ownReads++;
    return { path: 'notes/cloud.md', text: 'CLOUD_PROJECT_SECRET_CONTENT' };
  });
  const ownOffset = panel.events.length;
  panel.command({ t: 'prompt', text: `Summarize this cloud file:\n${ownRef}` });
  const ownEnd = await panel.wait('turn-end', ownOffset);
  assert.equal(ownEnd.isError, false, JSON.stringify(panel.events.slice(ownOffset)));
  assert.equal(ownReads, 1);
  assert.equal(requests.length, 1);
  const sentJson = JSON.stringify(requests[0]);
  assert.match(sentJson, /CLOUD_PROJECT_SECRET_CONTENT/);
  assert.doesNotMatch(sentJson, /stashbase-sync-context/);

  // 2. A Cloud Agent reference from another project is refused before reaching upstream.
  let foreignReads = 0;
  const foreignRef = createCloudAgentReference(otherProject, async () => {
    foreignReads++;
    return { path: 'notes/other.md', text: 'FOREIGN_PROJECT_CONTENT' };
  });
  const foreignOffset = panel.events.length;
  panel.command({ t: 'prompt', text: `Read foreign cloud file:\n${foreignRef}` });
  const foreignEnd = await panel.wait('turn-end', foreignOffset);
  assert.equal(foreignEnd.isError, true, JSON.stringify(panel.events.slice(foreignOffset)));
  assert.equal(foreignReads, 0);
  assert.equal(requests.length, 1);
  assert.ok(panel.events.slice(foreignOffset).some(
    e => e.t === 'error' && /Cloud Agent file reference is unavailable/i.test(e.message),
  ));
});
