import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentClientEvent, AgentServerEvent } from '../../shared/agent-protocol.ts';
import type { AgentRuntimeSocket } from '../agent-socket-continuity.ts';
import { registerProjectFolderAsync } from '../folder.ts';
import { HostedAgentBroker } from '../hosted-agent-broker.ts';
import { PiPanelSession, stopPiRuntime } from '../pi-agent.ts';
import { piShellCommandInput } from '../pi-tools.ts';

class Panel extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly events: AgentServerEvent[] = [];

  send(raw: string) {
    this.events.push(JSON.parse(raw));
    this.emit('event');
  }

  command(event: AgentClientEvent) {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }

  close() {
    if (!this.readyState) return;
    this.readyState = 0;
    this.emit('close');
  }

  wait<T extends AgentServerEvent['t']>(type: T, after = 0): Promise<Extract<AgentServerEvent, { t: T }>> {
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.off('event', receive); };
      const receive = () => {
        const event = this.events.slice(after).find(event => event.t === type);
        if (event) { cleanup(); resolve(event as Extract<AgentServerEvent, { t: T }>); }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Waiting for ${type}: ${JSON.stringify(this.events.slice(after))}`));
      }, 15_000);
      this.on('event', receive);
      receive();
    });
  }
}

test('Pi recognizes only its command and harmless shell metadata for Auto grants', () => {
  assert.deepEqual(piShellCommandInput({ command: 'pwd', description: 'Where am I?', timeout: 10 }), { command: 'pwd' });
  for (const args of [{ cwd: '/tmp' }, { directories: ['/tmp'] }, { description: true }, { timeout: -1 }, { timeout: Infinity }]) {
    assert.equal(piShellCommandInput({ command: 'pwd', ...args }), undefined);
  }
});

test('Pi enforces Auto/Turbo permissions, memory and native protected paths through a real session', { timeout: 90_000 }, async t => {
  const folder = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-auto-permission-'));
  await registerProjectFolderAsync(folder);
  const panel = new Panel();
  let requests = 0;
  let action: { name: string; arguments: Record<string, unknown> } | undefined;
  const broker = new HostedAgentBroker({
    accessToken: async () => 'fixture',
    upstreamUrl: 'https://fixture.invalid/chat',
    clientVersion: () => 'test',
    fetch: async () => {
      const tool = action;
      action = undefined;
      const base = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture' };
      const delta = tool ? { tool_calls: [{
        index: 0,
        id: `fixture-${++requests}`,
        type: 'function',
        function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
      }] } : { content: 'Fixture reply' };
      return new Response([
        { ...base, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }] },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  t.after(async () => {
    panel.close();
    await Promise.all([stopPiRuntime(), broker.close()]);
  });
  new PiPanelSession(panel as unknown as AgentRuntimeSocket, { folder, windowId: 'fixture-auto', access: 'auto' }, {
    start: broker.start.bind(broker),
    channel: broker.runtime.bind(broker),
    begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker),
    diagnostic: broker.diagnostic.bind(broker),
    release: broker.releaseChannel.bind(broker),
    profiles: async () => [{
      id: 'stashbase-agent-default', displayName: 'Fixture', version: 1, isDefault: true,
      contextTokenLimit: 128_000, outputTokenLimit: 8_000,
    }],
  });
  await panel.wait('ready');
  function start(name: string, args: Record<string, unknown>) {
    const offset = panel.events.length;
    action = { name, arguments: args };
    panel.command({ t: 'prompt', text: 'Exercise the fixture action.' });
    return offset;
  }
  async function finish(offset: number, expectError = false) {
    assert.equal((await panel.wait('turn-end', offset)).isError, false);
    assert.equal(panel.events.slice(offset).some(event => event.t === 'tool-result' && Boolean(event.isError) === expectError), true);
  }
  function noCard(offset: number) {
    assert.equal(panel.events.slice(offset).some(event => event.t === 'permission'), false);
  }
  const pwd = process.platform === 'win32' ? 'Get-Location' : 'pwd';
  let offset = start('bash', { command: pwd, description: 'Locate project', timeout: 10 });
  await finish(offset);
  noCard(offset);

  offset = start('bash', { command: pwd, description: 'Unknown option', cwd: folder });
  const unknown = await panel.wait('permission', offset);
  assert.equal(unknown.name, 'Bash');
  assert.equal(unknown.approvalScopes, undefined);
  panel.command({ t: 'permission-reply', id: unknown.id, allow: false });
  await finish(offset, true);

  // The current upstream Auto contract permits ordinary project changes.
  offset = start('bash', { command: 'mkdir proposed-draft', description: 'Organize project', timeout: 10 });
  await finish(offset);
  noCard(offset);
  assert.ok(fs.existsSync(path.join(folder, 'proposed-draft')));

  const note = path.join(folder, 'draft.md');
  offset = start('write', { path: note, content: 'Local draft' });
  await finish(offset);
  noCard(offset);
  assert.equal(fs.readFileSync(note, 'utf8'), 'Local draft');

  fs.writeFileSync(path.join(folder, 'facts.md'), 'Heading\nWorkshop count: 12\n');
  offset = start('stashbase_read_file', { path: 'facts.md', offset: 2, limit: 1 });
  const facts = await panel.wait('tool-result', offset);
  assert.equal(facts.isError, false, facts.content);
  assert.match(facts.content, /Workshop count: 12/);
  assert.doesNotMatch(facts.content, /Heading/);
  await finish(offset);
  noCard(offset);

  offset = start('stashbase_read_file', { path: 'proposed-draft/../facts.md' });
  await finish(offset, true);
  noCard(offset);

  const syntheticSensitive = path.join(folder, '.env');
  fs.writeFileSync(syntheticSensitive, 'TEST_FIXTURE_ONLY=1');
  offset = start('stashbase_read_file', { file_path: '.env' });
  const projectRead = await panel.wait('permission', offset);
  assert.equal(projectRead.name, 'Read');
  panel.command({ t: 'permission-reply', id: projectRead.id, allow: false });
  await finish(offset, true);
  assert.doesNotMatch((await panel.wait('tool-result', offset)).content, /TEST_FIXTURE_ONLY/);

  offset = start('read', { path: syntheticSensitive });
  const read = await panel.wait('permission', offset);
  assert.equal(read.name, 'Read');
  assert.equal(read.approvalScopes, undefined);
  panel.command({ t: 'permission-reply', id: read.id, allow: false });
  await finish(offset, true);

  const protectedDir = path.join(folder, '.stashbase');
  fs.mkdirSync(protectedDir);
  const protectedFile = path.join(protectedDir, 'fixture.txt');
  offset = start('write', { path: protectedFile, content: 'forbidden fixture' });
  await finish(offset, true);
  noCard(offset);
  assert.equal(fs.existsSync(protectedFile), false);

  const external = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-external-'));
  const output = path.join(external, 'one.txt');
  offset = start('write', { path: output, content: 'External draft' });
  const write = await panel.wait('permission', offset);
  assert.equal(write.name, 'Write');
  assert.deepEqual(write.approvalScopes, ['session']);
  assert.equal(fs.existsSync(output), false);
  panel.command({ t: 'permission-reply', id: write.id, allow: true, scope: 'session' });
  await finish(offset);
  assert.equal(fs.readFileSync(output, 'utf8'), 'External draft');

  const repeat = path.join(external, 'two.txt');
  offset = start('write', { path: repeat, content: 'Remembered grant' });
  await finish(offset);
  noCard(offset);
  assert.equal(fs.readFileSync(repeat, 'utf8'), 'Remembered grant');

  panel.command({ t: 'set-mode', mode: 'turbo' });
  offset = start('write', { path: protectedFile, content: 'forbidden even in Turbo' });
  await finish(offset, true);
  noCard(offset);
  assert.equal(fs.existsSync(protectedFile), false);

  if (process.platform !== 'win32') {
    const alias = path.join(folder, 'protected-alias');
    fs.symlinkSync(protectedDir, alias, 'dir');
    offset = start('write', { path: path.join(alias, 'fixture.txt'), content: 'forbidden alias' });
    await finish(offset, true);
    noCard(offset);
    assert.equal(fs.existsSync(protectedFile), false);
  }

  panel.command({ t: 'set-mode', mode: 'auto' });
  const cancelled = path.join(external, 'cancelled.txt');
  offset = start('write', { path: cancelled, content: 'never saved' });
  const pending = await panel.wait('permission', offset);
  panel.command({ t: 'interrupt' });
  await panel.wait('turn-end', offset);
  panel.command({ t: 'permission-reply', id: pending.id, allow: true });
  assert.equal(fs.existsSync(cancelled), false);

  offset = start('write', { path: cancelled, content: 'approved by mode switch' });
  const switchCard = await panel.wait('permission', offset);
  panel.command({ t: 'permission-reply', id: switchCard.id, allow: true, switchToTurbo: true });
  assert.equal((await panel.wait('access-mode', offset)).mode, 'turbo');
  await finish(offset);
  assert.equal(fs.readFileSync(cancelled, 'utf8'), 'approved by mode switch');

  const question = 'Choose an example';
  offset = start('question', { questions: [{ question, header: 'Fixture', options: [
    { label: 'A', description: 'Option A' }, { label: 'B', description: 'Option B' },
  ] }] });
  const questionCard = await panel.wait('permission', offset);
  assert.equal(questionCard.name, 'AskUserQuestion');
  panel.command({ t: 'set-mode', mode: 'turbo' });
  await panel.wait('access-mode', offset);
  assert.equal(panel.events.slice(offset).some(event => event.t === 'turn-end'), false);
  panel.command({ t: 'permission-reply', id: questionCard.id, allow: true, answers: { [question]: 'A' } });
  await finish(offset);
});
