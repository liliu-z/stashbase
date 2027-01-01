import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import type { AgentClientEvent, AgentServerEvent } from '../../shared/agent-protocol.ts';
import type { AgentRuntimeSocket } from '../agent-socket-continuity.ts';
import { registerProjectFolderAsync } from '../folder.ts';
import { HostedAgentBroker } from '../hosted-agent-broker.ts';
import type { HostedAgentProfile } from '../hosted-agent-models.ts';
import { PiPanelSession, stopPiRuntime } from '../pi-agent.ts';
import { piHistoryActions } from '../pi-history.ts';
import { mount as attachUploads } from '../routes/attach.ts';
import { attachmentPdf } from './attachment-fixtures.ts';

const THINKING_FORMAT = 'stashbase-anthropic-v1';

interface WireToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface WireMessage {
  role?: string;
  content?: unknown;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
  reasoning_details?: Array<{ type?: string; format?: string; text?: string; signature?: string; data?: string }>;
}

interface WireRequest {
  model?: string;
  max_tokens?: number;
  stream?: boolean;
  messages?: WireMessage[];
  tools?: Array<{ type?: string; function?: { name?: string; parameters?: unknown } }>;
}

class Panel extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  events: AgentServerEvent[] = [];

  send(raw: string) {
    const event = JSON.parse(raw) as AgentServerEvent;
    this.events.push(event);
    this.emit('event', event);
  }

  command(command: AgentClientEvent) {
    this.emit('message', Buffer.from(JSON.stringify(command)));
  }

  async wait<T extends AgentServerEvent['t']>(type: T, after = 0, timeoutMs = 15_000): Promise<Extract<AgentServerEvent, { t: T }>> {
    const existing = this.events.slice(after).find(event => event.t === type);
    if (existing) return existing as Extract<AgentServerEvent, { t: T }>;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('event', receive);
        reject(new Error(`Timed out waiting for ${type}. Events: ${JSON.stringify(this.events.slice(after))}`));
      }, timeoutMs);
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

function sse(
  deltas: Array<Record<string, unknown>>,
  finish: string,
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  },
): Response {
  const envelope = { id: 'long-ctx-fixture', model: 'claude-haiku-5-5', object: 'chat.completion.chunk', created: 1 };
  const frames = [
    ...deltas.map((delta, index) => ({
      ...envelope,
      choices: [{ index: 0, delta: index === 0 ? { role: 'assistant', ...delta } : delta, finish_reason: null }],
    })),
    { ...envelope, choices: [{ index: 0, delta: {}, finish_reason: finish }] },
    ...(usage ? [{ ...envelope, choices: [], usage }] : []),
  ];
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function signedThinkingDelta(text: string, signature: string, index = 0): Array<Record<string, unknown>> {
  return [
    { reasoning_content: text },
    {
      reasoning_details: [
        { type: 'reasoning.text', index, format: THINKING_FORMAT, text, signature },
      ],
    },
  ];
}

function hasNonEmptyContent(content: unknown): boolean {
  if (typeof content === 'string') return content.length > 0;
  if (!Array.isArray(content)) return false;
  return content.some(part => {
    if (!part || typeof part !== 'object') return false;
    const block = part as { type?: string; text?: string; image_url?: { url?: string } };
    if (block.type === 'text') return typeof block.text === 'string' && block.text.length > 0;
    if (block.type === 'image_url') return typeof block.image_url?.url === 'string' && block.image_url.url.length > 0;
    return true;
  });
}

/** Validate the outgoing broker request against the strict Anthropic/hosted-gateway wire contract:
 *  role alternation, tool_use/tool_result pairing, valid JSON tool arguments, valid data URLs,
 *  no leaked attachment markers, and bounded positive max_tokens. */
function assertStrictHostedWireRequest(
  req: WireRequest,
  options: { outputTokenLimit: number; label: string },
): void {
  const ctx = `[${options.label}]`;
  assert.ok(Array.isArray(req.messages) && req.messages.length > 0, `${ctx} messages must be non-empty`);
  assert.equal(req.stream, true, `${ctx} stream must be true`);
  assert.ok(
    typeof req.max_tokens === 'number' && Number.isInteger(req.max_tokens) && req.max_tokens >= 1 && req.max_tokens <= options.outputTokenLimit,
    `${ctx} max_tokens (${req.max_tokens}) must be in [1, ${options.outputTokenLimit}]`,
  );

  if (req.tools !== undefined) {
    assert.ok(Array.isArray(req.tools), `${ctx} tools must be an array`);
    for (const tool of req.tools) {
      assert.equal(tool.type, 'function', `${ctx} only local function tools are allowed`);
      assert.ok(typeof tool.function?.name === 'string' && tool.function.name.length > 0, `${ctx} tool must have a name`);
    }
  }

  let sawConversation = false;
  let lastRawRole: string | null = null;
  let lastAnthropicRole: 'user' | 'assistant' | null = null;
  let pendingToolIds: Set<string> | null = null;

  for (const [index, msg] of req.messages.entries()) {
    const pos = `${ctx} message[${index}] (${msg.role})`;
    assert.ok(typeof msg.role === 'string', `${pos} missing role`);

    // Ensure no internal attachment marker leaks past the broker boundary in live conversation turns
    // (compaction's standalone `<conversation>` serializer quotes raw session text for summarization).
    const rawJson = JSON.stringify(msg.content ?? '');
    const isCompactionTranscript = msg.role === 'user' && rawJson.includes('<conversation>\\n');
    if (!isCompactionTranscript) {
      assert.doesNotMatch(rawJson, /StashBase attachment reference/u, `${pos} leaked internal attachment reference`);
    }

    if (msg.role === 'system' || msg.role === 'developer') {
      assert.equal(sawConversation, false, `${pos} mid-conversation system message is rejected by Claude`);
      assert.ok(typeof msg.content === 'string' && msg.content.length > 0, `${pos} system content must be non-empty string`);
      lastRawRole = msg.role;
      continue;
    }

    if (!sawConversation) {
      assert.equal(msg.role, 'user', `${pos} first conversation message must be user`);
      sawConversation = true;
    }

    if (msg.role === 'user') {
      assert.notEqual(lastRawRole, 'user', `${pos} consecutive user messages must be coalesced before gateway`);
      assert.ok(hasNonEmptyContent(msg.content), `${pos} user message must have non-empty content`);
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          const block = part as { type?: string; text?: unknown; file?: unknown; image_url?: { url?: string } };
          assert.notEqual(block.type, 'file', `${pos} broker must adapt PDF file parts to image_url`);
          if (block.type === 'text') {
            assert.ok(typeof block.text === 'string' && block.text.length > 0, `${pos} text content blocks must be non-empty for Anthropic`);
          }
          if (block.type === 'image_url') {
            const url = block.image_url?.url ?? '';
            assert.match(url, /^data:(?:image\/(?:png|jpeg|gif|webp)|application\/pdf);base64,[A-Za-z0-9+/]+=*$/i, `${pos} invalid media data URL`);
          }
        }
      }
      // Synthetic user image blocks may follow tool results directly (mapped into the same Anthropic user message).
      if (lastRawRole !== 'tool' && pendingToolIds) {
        assert.equal(pendingToolIds.size, 0, `${pos} dangling tool_calls before user turn: ${[...pendingToolIds].join(',')}`);
        pendingToolIds = null;
      }
      lastRawRole = 'user';
      lastAnthropicRole = 'user';
      continue;
    }

    if (msg.role === 'assistant') {
      if (pendingToolIds) {
        assert.equal(pendingToolIds.size, 0, `${pos} dangling tool_calls before next assistant turn: ${[...pendingToolIds].join(',')}`);
        pendingToolIds = null;
      }
      assert.notEqual(lastAnthropicRole, 'assistant', `${pos} consecutive assistant messages are rejected by Claude`);
      const hasCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
      const hasReasoning = Array.isArray(msg.reasoning_details) && msg.reasoning_details.length > 0;
      assert.ok(hasNonEmptyContent(msg.content) || hasCalls || hasReasoning, `${pos} empty assistant message`);

      if (hasCalls) {
        pendingToolIds = new Set();
        for (const call of msg.tool_calls!) {
          assert.equal(call.type, 'function', `${pos} tool_call must be function`);
          assert.ok(typeof call.id === 'string' && call.id.length > 0, `${pos} tool_call missing id`);
          assert.ok(typeof call.function?.name === 'string' && call.function.name.length > 0, `${pos} tool_call missing name`);
          assert.equal(typeof call.function?.arguments, 'string', `${pos} tool_call arguments must be JSON string`);
          const parsed = JSON.parse(call.function!.arguments!);
          assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${pos} tool_call arguments must be JSON object`);
          pendingToolIds.add(call.id);
        }
      }
      lastRawRole = 'assistant';
      lastAnthropicRole = 'assistant';
      continue;
    }

    if (msg.role === 'tool') {
      assert.ok(typeof msg.tool_call_id === 'string' && msg.tool_call_id.length > 0, `${pos} tool message missing tool_call_id`);
      assert.ok(pendingToolIds?.has(msg.tool_call_id), `${pos} orphaned tool_result for ${msg.tool_call_id}`);
      pendingToolIds!.delete(msg.tool_call_id);
      if (pendingToolIds!.size === 0) pendingToolIds = null;
      assert.ok(typeof msg.content === 'string' && msg.content.length > 0, `${pos} tool result content must be non-empty string`);
      lastRawRole = 'tool';
      lastAnthropicRole = 'user';
      continue;
    }

    assert.fail(`${pos} unsupported role`);
  }

  assert.equal(pendingToolIds, null, `${ctx} request ended with unresolved tool_calls`);
  assert.equal(lastAnthropicRole, 'user', `${ctx} final Anthropic message must be user/tool_result`);
}

function prefixDigest(req: WireRequest, endIndex: number): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      tools: req.tools ?? null,
      messages: (req.messages ?? []).slice(0, endIndex),
    }))
    .digest('hex');
}

function createLongContextHarness(
  t: test.TestContext,
  options: {
    profile: HostedAgentProfile;
    handler: (req: WireRequest, callIndex: number) => Response | Promise<Response>;
  },
) {
  const requests: WireRequest[] = [];
  const wireErrors: string[] = [];
  // Emulate Claude 5.5 Preserved Thinking Prefix Binding: every signed thinking
  // block emitted by the gateway is cryptographically bound to the exact
  // `(tools, messages)` prefix that produced it. Replaying a signature after
  // mutating any earlier message, system prompt, or tool definition must fail.
  const boundThinkingPrefixes = new Map<string, string>();
  const broker = new HostedAgentBroker({
    accessToken: async () => 'test-hosted-token',
    upstreamUrl: 'https://fixture.invalid/v1/agent/chat/completions',
    clientVersion: () => '2.22.30-test',
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as WireRequest;
      const callIndex = requests.length;
      requests.push(body);
      try {
        assertStrictHostedWireRequest(body, {
          outputTokenLimit: options.profile.outputTokenLimit,
          label: `${options.profile.id}#${callIndex + 1}`,
        });
        for (const [idx, msg] of (body.messages ?? []).entries()) {
          if (msg.role !== 'assistant' || !Array.isArray(msg.reasoning_details)) continue;
          for (const detail of msg.reasoning_details) {
            const sig = detail?.signature;
            if (!sig) continue;
            const expectedPrefix = boundThinkingPrefixes.get(sig);
            if (!expectedPrefix) continue;
            const actualPrefix = prefixDigest(body, idx);
            assert.equal(
              actualPrefix,
              expectedPrefix,
              `[${options.profile.id}#${callIndex + 1}] Invalid signature in thinking block (${sig}): prefix mutated ahead of replayed thinking block`,
            );
          }
        }
      } catch (error) {
        wireErrors.push(error instanceof Error ? error.message : String(error));
        throw error;
      }
      const response = await options.handler(body, callIndex);
      if (response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
        const cloned = response.clone();
        const text = await cloned.text();
        const currentPrefix = prefixDigest(body, body.messages?.length ?? 0);
        for (const line of text.split('\n')) {
          if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
          try {
            const frame = JSON.parse(line.slice(6)) as {
              choices?: Array<{ delta?: { reasoning_details?: Array<{ signature?: string }> } }>;
            };
            for (const detail of frame.choices?.[0]?.delta?.reasoning_details ?? []) {
              if (detail.signature) boundThinkingPrefixes.set(detail.signature, currentPrefix);
            }
          } catch {
            // ignore non-JSON frames
          }
        }
      }
      return response;
    },
  });

  const dependencies = {
    start: broker.start.bind(broker),
    channel: broker.runtime.bind(broker),
    begin: broker.beginTurn.bind(broker),
    end: broker.endTurn.bind(broker),
    diagnostic: broker.diagnostic.bind(broker),
    release: broker.releaseChannel.bind(broker),
    profiles: async () => [options.profile],
  };

  const panels: Panel[] = [];
  t.after(async () => {
    for (const panel of panels) panel.close();
    await stopPiRuntime();
    await broker.close();
    assert.deepEqual(wireErrors, [], 'every outgoing broker request must satisfy strict hosted wire invariants');
  });

  const openPanel = async (project: string, windowId: string, resume?: string) => {
    const panel = new Panel();
    panels.push(panel);
    new PiPanelSession(
      panel as unknown as AgentRuntimeSocket,
      { folder: project, windowId, access: 'auto', ...(resume ? { resume } : {}) },
      dependencies,
    );
    await panel.wait('ready');
    return panel;
  };

  return { broker, requests, wireErrors, openPanel };
}

test('Pi long-context 120k pruning stays append-only mid-loop, strips stale signatures after pruning/resume, and preserves UI history', { timeout: 60_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-long-prune-'));
  await registerProjectFolderAsync(project);
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));

  // Create three substantial project documents so stashbase_read_file returns >128k chars total across tool calls.
  for (let i = 1; i <= 3; i++) {
    const line = `Chapter ${i} — Análisis detallado / Подробный анализ section entry with structured prose.\n`;
    fs.writeFileSync(path.join(project, `doc-${i}.md`), line.repeat(750));
  }

  const profile: HostedAgentProfile = {
    id: 'claude-haiku-5-5',
    version: 1,
    displayName: 'Claude Haiku 5.5',
    contextTokenLimit: 1_000_000,
    outputTokenLimit: 32_000,
    isDefault: true,
  };

  const script: Array<() => Response> = [
    // Turn 1, step 1: read doc-1 with adaptive thinking signature
    () => sse([
      ...signedThinkingDelta('Need to inspect doc-1 first.', 'sig_turn1_step1'),
      { tool_calls: [{ index: 0, id: 'toolu_doc1', type: 'function', function: { name: 'stashbase_read_file', arguments: JSON.stringify({ path: 'doc-1.md', offset: 1, limit: 750 }) } }] },
    ], 'tool_calls', { prompt_tokens: 45_000, completion_tokens: 180 }),
    // Turn 1, step 2: read doc-2
    () => sse([
      ...signedThinkingDelta('Now inspect doc-2.', 'sig_turn1_step2'),
      { tool_calls: [{ index: 0, id: 'toolu_doc2', type: 'function', function: { name: 'stashbase_read_file', arguments: JSON.stringify({ path: 'doc-2.md', offset: 1, limit: 750 }) } }] },
    ], 'tool_calls', { prompt_tokens: 88_000, completion_tokens: 210 }),
    // Turn 1, step 3: mid-loop crosses 120k (exact Rodi #2 watermark: 119,902 + 437 = 120,339);
    // text pruning must stay append-only mid-loop below 150k so thinking prefix bindings & prompt cache stay intact!
    () => sse([
      ...signedThinkingDelta('Now inspect doc-3.', 'sig_turn1_step3'),
      { tool_calls: [{ index: 0, id: 'toolu_doc3', type: 'function', function: { name: 'stashbase_read_file', arguments: JSON.stringify({ path: 'doc-3.md', offset: 1, limit: 750 }) } }] },
    ], 'tool_calls', { prompt_tokens: 119_902, completion_tokens: 437 }),
    // Turn 1, step 4: completes turn above 120k (123,135 + 581 = 123,716), triggering turn-boundary pruning
    () => sse([
      ...signedThinkingDelta('Synthesizing all three documents.', 'sig_turn1_final'),
      { content: 'Completed analysis of doc-1, doc-2, and doc-3.' },
    ], 'stop', { prompt_tokens: 123_135, completion_tokens: 581 }),
    // Turn 2: after turn_end context_edit pruned doc-1 output; stale prior-turn signatures are stripped
    () => sse([
      ...signedThinkingDelta('Continuing after pruning.', 'sig_turn2'),
      { content: 'Follow-up after 120k pruning succeeded.' },
    ], 'stop', { prompt_tokens: 82_000, completion_tokens: 300 }),
    // Turn 3: after closing and resuming from disk JSONL
    () => sse([
      ...signedThinkingDelta('Continuing after resume.', 'sig_turn3'),
      { content: 'Resumed session turn succeeded.' },
    ], 'stop', { prompt_tokens: 84_000, completion_tokens: 250 }),
  ];

  const harness = createLongContextHarness(t, {
    profile,
    handler: () => {
      const next = script.shift();
      assert.ok(next, 'unexpected extra model call');
      return next();
    },
  });

  const panel = await harness.openPanel(project, 'long-prune-1');
  const { id } = await panel.wait('session-id');

  const turn1Offset = panel.events.length;
  panel.command({ t: 'prompt', text: 'Read doc-1.md, doc-2.md, and doc-3.md and compare them.' });
  assert.equal((await panel.wait('turn-end', turn1Offset)).isError, false);

  // Request 4 (mid-turn right after 120,339 tokens): doc-1 must NOT be pruned mid-loop below 150k,
  // and all three active-loop thinking signatures must remain intact and pass strict prefix binding!
  const midLoopReq = harness.requests[3]!;
  const midLoopDoc1 = midLoopReq.messages!.find(m => m.role === 'tool' && m.tool_call_id === 'toolu_doc1');
  assert.match(String(midLoopDoc1?.content), /Chapter 1/, 'mid-loop tool output below 150k must stay append-only');
  const midLoopSigs = midLoopReq.messages!
    .filter(m => m.role === 'assistant')
    .flatMap(m => m.reasoning_details ?? [])
    .map(d => d.signature);
  assert.deepEqual(midLoopSigs, ['sig_turn1_step1', 'sig_turn1_step2', 'sig_turn1_step3']);

  const turn2Offset = panel.events.length;
  panel.command({ t: 'prompt', text: 'Now refine the executive summary.' });
  assert.equal((await panel.wait('turn-end', turn2Offset)).isError, false);

  // Request 5 (Turn 2): context_edit pruned doc-1 at turn end, and stale prior-turn thinking signatures
  // must be stripped so Claude 5.5 prefix binding never rejects the request.
  const turn2Request = harness.requests[4]!;
  assert.ok((turn2Request.max_tokens ?? 0) >= 32_000, `expected healthy max_tokens on 200k window, got ${turn2Request.max_tokens}`);
  const doc1ToolMsg = turn2Request.messages!.find(m => m.role === 'tool' && m.tool_call_id === 'toolu_doc1');
  const doc3ToolMsg = turn2Request.messages!.find(m => m.role === 'tool' && m.tool_call_id === 'toolu_doc3');
  assert.ok(doc1ToolMsg && typeof doc1ToolMsg.content === 'string');
  assert.match(doc1ToolMsg.content, /Earlier stashbase_read_file output cleared to save context/);
  assert.ok(doc3ToolMsg && typeof doc3ToolMsg.content === 'string');
  assert.match(doc3ToolMsg.content, /Chapter 3/);

  const replayedSignatures = turn2Request.messages!
    .filter(m => m.role === 'assistant')
    .flatMap(m => m.reasoning_details ?? [])
    .map(d => d.signature);
  assert.deepEqual(replayedSignatures, [], 'stale prior-turn thinking signatures must be stripped after context_edit');

  // Closing and resuming the session must preserve the pruned context on wire AND full history for UI,
  // with zero stale pre-resume signatures replayed.
  panel.close();
  await stopPiRuntime();

  const resumed = await harness.openPanel(project, 'long-prune-2', id);
  const turn3Offset = resumed.events.length;
  resumed.command({ t: 'prompt', text: 'Add a short conclusion.' });
  assert.equal((await resumed.wait('turn-end', turn3Offset)).isError, false);

  const turn3Request = harness.requests[5]!;
  const resumedDoc1ToolMsg = turn3Request.messages!.find(m => m.role === 'tool' && m.tool_call_id === 'toolu_doc1');
  assert.match(String(resumedDoc1ToolMsg?.content), /Earlier stashbase_read_file output cleared to save context/);
  const resumedSigs = turn3Request.messages!
    .filter(m => m.role === 'assistant')
    .flatMap(m => m.reasoning_details ?? [])
    .map(d => d.signature);
  assert.deepEqual(resumedSigs, [], 'stale pre-resume thinking signatures must be stripped on resume');

  const uiHistory = JSON.stringify(await piHistoryActions().messages(id, project));
  assert.match(uiHistory, /Chapter 1/, 'UI transcript must keep original unpruned tool output');
  assert.match(uiHistory, /Resumed session turn succeeded/);
});

test('Pi long-context threshold compaction (user-cut and split-turn tool-cut) keeps strict wire validity across follow-ups and resume', { timeout: 60_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-long-compact-'));
  await registerProjectFolderAsync(project);
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));

  fs.writeFileSync(path.join(project, 'notes.md'), `${'Detailed project background paragraph for split-turn testing. '.repeat(200)}\n`);

  const profile: HostedAgentProfile = {
    id: 'claude-haiku-5-5',
    version: 1,
    displayName: 'Claude Haiku 5.5',
    contextTokenLimit: 200_000,
    outputTokenLimit: 64_000,
    isDefault: true,
  };

  let nextHandler: (req: WireRequest) => Response = () => sse([{ content: 'ok' }], 'stop');
  const harness = createLongContextHarness(t, {
    profile,
    handler: (req) => nextHandler(req),
  });

  const panel = await harness.openPanel(project, 'long-compact-1');
  const { id } = await panel.wait('session-id');

  // Seed enough history (> keepRecentTokens = 20k) so compaction can cut cleanly.
  for (let i = 0; i < 4; i++) {
    const offset = panel.events.length;
    nextHandler = () => sse([
      ...signedThinkingDelta(`Thinking on passage ${i}`, `sig_seed_${i}`),
      { content: `Ack passage ${i}.` },
    ], 'stop', { prompt_tokens: 20_000 + i * 20_000, completion_tokens: 300 });
    panel.command({ t: 'prompt', text: `Long passage ${i}: ${'Draft writing section with nuanced arguments. '.repeat(900)}` });
    assert.equal((await panel.wait('turn-end', offset)).isError, false);
  }

  // Trigger threshold compaction proactively on a 200k / 64k-output profile
  // (reserveTokens = 70,000 -> threshold = 130,000, ahead of the 136,000 gateway 413 cliff).
  const compactOffset = panel.events.length;
  const compactReqStart = harness.requests.length;
  let compactStep = 0;
  let sawSummaryCall = false;
  nextHandler = (req) => {
    // Compaction summarization calls omit `tools` and wrap the transcript in `<conversation>` / `# Conversation`.
    if (req.tools === undefined) {
      sawSummaryCall = true;
      return sse([{ content: '## Goal\nDraft the document.\n## Progress\nCompleted passages 0-3 and notes.md.' }], 'stop', {
        prompt_tokens: 55_000,
        completion_tokens: 400,
      });
    }
    compactStep++;
    if (compactStep === 1) {
      return sse([
        ...signedThinkingDelta('Reading notes before wrapping up.', 'sig_pre_compact_tool'),
        { tool_calls: [{ index: 0, id: 'toolu_notes', type: 'function', function: { name: 'stashbase_read_file', arguments: JSON.stringify({ path: 'notes.md', offset: 1, limit: 200 }) } }] },
      ], 'tool_calls', { prompt_tokens: 135_000, completion_tokens: 250 });
    }
    return sse([
      ...signedThinkingDelta('Post-compaction answer integrating notes.', 'sig_post_compact_final'),
      { content: 'Integrated notes.md into the outline.' },
    ], 'stop', { prompt_tokens: 35_000, completion_tokens: 500 });
  };

  panel.command({ t: 'prompt', text: `Integrate notes.md with this section: ${'Additional manuscript content. '.repeat(900)}` });
  assert.equal((await panel.wait('turn-end', compactOffset)).isError, false);
  assert.ok(
    panel.events.slice(compactOffset).some(event => event.t === 'notice' && /Compacting conversation history/i.test(event.message)),
    'threshold compaction should emit user notice',
  );
  assert.equal(sawSummaryCall, true, 'expected proactive threshold compaction summary call at 135k (> 130k threshold)');
  assert.equal(compactStep, 2, 'turn must continue cleanly after mid-turn split compaction');

  // Verify the summarization request carried no tools and valid max_tokens.
  const summaryReq = harness.requests.slice(compactReqStart).find(req => req.tools === undefined);
  assert.ok(summaryReq, 'expected summarization request without tools');
  assert.ok((summaryReq.max_tokens ?? 0) >= 8_000, `compaction summary max_tokens too small: ${summaryReq.max_tokens}`);

  // Send two post-compaction follow-ups; harness verifies strict wire validity AND zero stale
  // pre-compaction thinking signatures under Claude 5.5 prefix-binding checks.
  for (let i = 1; i <= 2; i++) {
    const offset = panel.events.length;
    nextHandler = () => sse([
      ...signedThinkingDelta(`Post-compaction thought ${i}`, `sig_post_${i}`),
      { content: `Post-compaction reply ${i}.` },
    ], 'stop', { prompt_tokens: 28_000 + i * 2_000, completion_tokens: 250 });
    panel.command({ t: 'prompt', text: `Post-compaction follow-up ${i}` });
    assert.equal((await panel.wait('turn-end', offset)).isError, false);
    const req = harness.requests.at(-1)!;
    assert.ok(Array.isArray(req.tools) && req.tools.length > 0, 'tools must remain declared after compaction');
    assert.match(JSON.stringify(req.messages![1]), /compacted into the following summary/i);
    assert.ok((req.max_tokens ?? 0) >= 32_000, `post-compaction max_tokens should recover, got ${req.max_tokens}`);
    const replayedSigs = req.messages!
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.reasoning_details ?? [])
      .map(d => d.signature);
    assert.equal(replayedSigs.includes('sig_pre_compact_tool'), false, 'pre-compaction signature must not be replayed');
  }

  // Resume from disk after compaction and verify the compacted projection reloads cleanly.
  panel.close();
  await stopPiRuntime();

  const resumed = await harness.openPanel(project, 'long-compact-2', id);
  const resumeOffset = resumed.events.length;
  nextHandler = () => sse([{ content: 'Post-compaction resumed reply.' }], 'stop', { prompt_tokens: 33_000, completion_tokens: 200 });
  resumed.command({ t: 'prompt', text: 'Continue after restart.' });
  assert.equal((await resumed.wait('turn-end', resumeOffset)).isError, false);
  assert.match(JSON.stringify(harness.requests.at(-1)!.messages![1]), /compacted into the following summary/i);
});

test('Pi long-context overflow recovery handles 413, context-exhausted length stop, and unread PDF protection', { timeout: 60_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-long-overflow-'));
  await registerProjectFolderAsync(project);
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));

  const uploadApp = express();
  attachUploads(uploadApp);
  const uploader = uploadApp.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => uploader.once('listening', resolve));
  const addr = uploader.address();
  assert.ok(addr && typeof addr === 'object');
  const batches = new Set<string>();
  t.after(async () => {
    uploader.closeAllConnections();
    await new Promise<void>(resolve => uploader.close(() => resolve()));
    for (const dir of batches) fs.rmSync(dir, { recursive: true, force: true });
  });
  const upload = async (name: string, bytes: Uint8Array) => {
    const form = new FormData();
    form.set('folder', project);
    form.set('files', new Blob([new Uint8Array(bytes)]), name);
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/agent/attach`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const { files } = await res.json() as { files: { path: string }[] };
    batches.add(path.dirname(files[0]!.path));
    return files[0]!.path;
  };

  const profile: HostedAgentProfile = {
    id: 'claude-haiku-5-5',
    version: 1,
    displayName: 'Claude Haiku 5.5',
    contextTokenLimit: 200_000,
    outputTokenLimit: 64_000,
    isDefault: true,
  };

  let nextHandler: (req: WireRequest) => Response = () => sse([{ content: 'ok' }], 'stop');
  const harness = createLongContextHarness(t, {
    profile,
    handler: (req) => nextHandler(req),
  });

  const panel = await harness.openPanel(project, 'long-overflow-1');

  // 1. Seed history + an answered PDF attachment.
  for (let i = 0; i < 4; i++) {
    const offset = panel.events.length;
    nextHandler = () => sse([{ content: `Seed reply ${i}` }], 'stop', { prompt_tokens: 15_000 + i * 15_000, completion_tokens: 200 });
    panel.command({ t: 'prompt', text: `History section ${i}: ${'Long manuscript draft content. '.repeat(1400)}` });
    assert.equal((await panel.wait('turn-end', offset)).isError, false);
  }

  const answeredPdf = await upload('answered.pdf', attachmentPdf());
  const pdfOffset = panel.events.length;
  nextHandler = () => sse([{ content: 'Read answered.pdf successfully.' }], 'stop', { prompt_tokens: 95_000, completion_tokens: 250 });
  panel.command({ t: 'prompt', text: 'Summarize answered.pdf', attachments: [answeredPdf] });
  assert.equal((await panel.wait('turn-end', pdfOffset)).isError, false);
  assert.match(JSON.stringify(harness.requests.at(-1)), /data:application\/pdf;base64,/);

  // 2. Gateway returns 413 agent_context_too_large on a text follow-up:
  //    Pi must retire answered PDF bytes, compact, retry once, and succeed.
  const overflow413Offset = panel.events.length;
  const overflow413Start = harness.requests.length;
  let step413 = 0;
  nextHandler = () => {
    step413++;
    if (step413 === 1) {
      return Response.json(
        { code: 'agent_context_too_large', message: 'The Agent request exceeds the model context limit.' },
        { status: 413 },
      );
    }
    if (step413 === 2) {
      return sse([{ content: 'Summary after 413 overflow including answered.pdf findings.' }], 'stop', { prompt_tokens: 30_000, completion_tokens: 200 });
    }
    return sse([{ content: 'Recovered cleanly from 413 overflow.' }], 'stop', { prompt_tokens: 18_000, completion_tokens: 180 });
  };
  panel.command({ t: 'prompt', text: 'Continue drafting without re-sending the old PDF.' });
  assert.equal((await panel.wait('turn-end', overflow413Offset)).isError, false);
  assert.equal(harness.requests.length - overflow413Start, 3);
  assert.doesNotMatch(JSON.stringify(harness.requests.at(-1)), /data:application\/pdf;base64,/, 'answered PDF must be retired after overflow compaction');

  // 3. Context-exhausted 1-token `length` stop recovers cleanly after refilling history.
  for (let i = 0; i < 4; i++) {
    const offset = panel.events.length;
    nextHandler = () => sse([{ content: `Post-413 reply ${i}` }], 'stop', { prompt_tokens: 25_000 + i * 20_000, completion_tokens: 200 });
    panel.command({ t: 'prompt', text: `Follow-up chapter ${i}: ${'Continued draft text. '.repeat(1400)}` });
    assert.equal((await panel.wait('turn-end', offset)).isError, false);
  }
  const lengthOffset = panel.events.length;
  let lengthStep = 0;
  nextHandler = () => {
    lengthStep++;
    if (lengthStep === 1) {
      return sse([{ content: ' ' }], 'length', { prompt_tokens: 196_000, completion_tokens: 1 });
    }
    if (lengthStep === 2) {
      return sse([{ content: 'Summary after 1-token length overflow.' }], 'stop', { prompt_tokens: 40_000, completion_tokens: 200 });
    }
    return sse([{ content: 'Recovered from 1-token length stop.' }], 'stop', { prompt_tokens: 20_000, completion_tokens: 220 });
  };
  panel.command({ t: 'prompt', text: 'Finish the chapter.' });
  assert.equal((await panel.wait('turn-end', lengthOffset)).isError, false, `wireErrors=${JSON.stringify(harness.wireErrors)} events=${JSON.stringify(panel.events.slice(lengthOffset))}`);
  assert.ok(panel.events.slice(lengthOffset).some(e => e.t === 'notice' && /context limit was reached/i.test(e.message)));

  // 4. Unread newly-attached PDF hitting 413 must STOP instead of lossy compaction.
  const unreadPdf = await upload('unread.pdf', attachmentPdf());
  const unreadOffset = panel.events.length;
  const unreadStart = harness.requests.length;
  nextHandler = () => Response.json(
    { code: 'agent_context_too_large', message: 'The Agent request exceeds the model context limit.' },
    { status: 413 },
  );
  panel.command({ t: 'prompt', text: 'Read this brand-new PDF', attachments: [unreadPdf] });
  const unreadEnd = await panel.wait('turn-end', unreadOffset);
  assert.equal(unreadEnd.isError, true);
  assert.equal(harness.requests.length - unreadStart, 1, 'must not compact away an unread attachment');
  const unreadErr = await panel.wait('error', unreadOffset);
  assert.deepEqual(unreadErr.failure, { kind: 'context-too-large' });
  assert.match(unreadErr.message, /new chat with the files/i);
});

test('Pi long-context session recovers cleanly after a 422 provider rejection without corrupting role alternation', { timeout: 60_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-long-422-'));
  await registerProjectFolderAsync(project);
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));

  const profile: HostedAgentProfile = {
    id: 'claude-haiku-5-5',
    version: 1,
    displayName: 'Claude Haiku 5.5',
    contextTokenLimit: 200_000,
    outputTokenLimit: 64_000,
    isDefault: true,
  };

  let nextHandler: (req: WireRequest) => Response = () => sse([{ content: 'ok' }], 'stop');
  const harness = createLongContextHarness(t, {
    profile,
    handler: (req) => nextHandler(req),
  });

  const panel = await harness.openPanel(project, 'long-422-1');

  // Establish a high-context turn with signed thinking.
  const t1Offset = panel.events.length;
  nextHandler = () => sse([
    ...signedThinkingDelta('Initial analysis.', 'sig_t1'),
    { content: 'Initial long-context answer.' },
  ], 'stop', { prompt_tokens: 118_000, completion_tokens: 500 });
  panel.command({ t: 'prompt', text: 'Start analysis.' });
  assert.equal((await panel.wait('turn-end', t1Offset)).isError, false);

  // Next turn receives a hosted 422 agent_provider_rejected: must fail cleanly with unwrapped message and no loop retry.
  const t2Offset = panel.events.length;
  const t2Start = harness.requests.length;
  nextHandler = () => Response.json(
    { error: { code: 'agent_provider_rejected', message: 'The Agent model provider rejected the request.', type: 'stashbase_hosted_error' } },
    { status: 422 },
  );
  panel.command({ t: 'prompt', text: 'Attempt that triggers 422.' });
  assert.equal((await panel.wait('turn-end', t2Offset)).isError, true);
  assert.equal(harness.requests.length - t2Start, 1, '422 must not trigger silent retry loops');
  const errEvent = await panel.wait('error', t2Offset);
  assert.equal(errEvent.message, 'The Agent model provider rejected the request.');
  assert.doesNotMatch(errEvent.message, /^422:/);

  // A subsequent turn in the same session must coalesce the failed user prompt with the new user prompt
  // so strict alternating-role gateways never see consecutive user messages.
  const t3Offset = panel.events.length;
  nextHandler = () => sse([
    ...signedThinkingDelta('Recovered cleanly.', 'sig_t3'),
    { content: 'Recovered after 422.' },
  ], 'stop', { prompt_tokens: 118_500, completion_tokens: 300 });
  panel.command({ t: 'prompt', text: 'Follow-up after 422.' });
  assert.equal((await panel.wait('turn-end', t3Offset)).isError, false);

  const t3Req = harness.requests.at(-1)!;
  const lastMsg = t3Req.messages!.at(-1)!;
  assert.equal(lastMsg.role, 'user');
  assert.match(JSON.stringify(lastMsg.content), /Attempt that triggers 422/);
  assert.match(JSON.stringify(lastMsg.content), /Follow-up after 422/);
});

test('Pi enforces clean 64 KiB line-window truncation on huge multilingual reads and compacts 128k profiles before max_tokens collapses', { timeout: 60_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-long-128k-'));
  await registerProjectFolderAsync(project);
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));

  // Huge multilingual file (~160 KiB UTF-8) to exercise stashbase_read_file truncation.
  const hugeContent = Array.from(
    { length: 2_500 },
    (_, i) => `Line ${i + 1}: Español & Русский & 中文 — structured draft paragraph content.\n`,
  ).join('');
  fs.writeFileSync(path.join(project, 'huge-multilingual.md'), hugeContent);

  const profile: HostedAgentProfile = {
    id: 'stashbase-agent-default',
    version: 1,
    displayName: '128K Fixture',
    contextTokenLimit: 128_000,
    outputTokenLimit: 16_000,
    isDefault: true,
  };

  let nextHandler: (req: WireRequest) => Response = () => sse([{ content: 'ok' }], 'stop');
  const harness = createLongContextHarness(t, {
    profile,
    handler: (req) => nextHandler(req),
  });

  const panel = await harness.openPanel(project, 'long-128k-1');

  // 1. Reading a 160 KiB multilingual file via stashbase_read_file must truncate cleanly with nextOffset.
  const readOffset = panel.events.length;
  let readStep = 0;
  nextHandler = () => {
    readStep++;
    if (readStep === 1) {
      return sse([
        { tool_calls: [{ index: 0, id: 'toolu_huge', type: 'function', function: { name: 'stashbase_read_file', arguments: JSON.stringify({ path: 'huge-multilingual.md', offset: 1, limit: 2500 }) } }] },
      ], 'tool_calls', { prompt_tokens: 10_000, completion_tokens: 100 });
    }
    return sse([{ content: 'Read first bounded window of huge-multilingual.md.' }], 'stop', { prompt_tokens: 35_000, completion_tokens: 150 });
  };
  panel.command({ t: 'prompt', text: 'Read huge-multilingual.md' });
  assert.equal((await panel.wait('turn-end', readOffset)).isError, false);

  const readToolResult = panel.events.slice(readOffset).find(e => e.t === 'tool-result' && e.id === 'toolu_huge');
  assert.ok(readToolResult && readToolResult.t === 'tool-result' && !readToolResult.isError);
  const parsedTool = JSON.parse(readToolResult.content) as { truncated?: boolean; nextOffset?: number; content?: string };
  assert.equal(parsedTool.truncated, true, 'huge read_file must be truncated to context budget');
  assert.ok(typeof parsedTool.nextOffset === 'number' && parsedTool.nextOffset > 1, 'truncated read_file must expose nextOffset');
  assert.ok((parsedTool.content?.length ?? 0) <= 65_536 + 128, 'truncated content must stay within 64 KiB budget');

  // 2. Grow a 128k-window session past threshold (128,000 - 16,384 = 111,616) and verify compaction runs
  //    so the next turn receives healthy max_tokens instead of collapsing to 1.
  for (let i = 0; i < 4; i++) {
    const offset = panel.events.length;
    nextHandler = () => sse([{ content: `Draft turn ${i}` }], 'stop', { prompt_tokens: 45_000 + i * 15_000, completion_tokens: 200 });
    panel.command({ t: 'prompt', text: `Section ${i}: ${'Long English draft prose for 128k test. '.repeat(1000)}` });
    assert.equal((await panel.wait('turn-end', offset)).isError, false);
  }

  const thresholdOffset = panel.events.length;
  let thresholdStep = 0;
  nextHandler = () => {
    thresholdStep++;
    if (thresholdStep === 1) {
      return sse([{ content: 'Crossing 128k compaction threshold cleanly.' }], 'stop', { prompt_tokens: 115_000, completion_tokens: 300 });
    }
    return sse([{ content: '128k threshold compaction summary.' }], 'stop', { prompt_tokens: 40_000, completion_tokens: 250 });
  };
  panel.command({ t: 'prompt', text: 'Continue drafting past threshold.' });
  assert.equal((await panel.wait('turn-end', thresholdOffset)).isError, false);
  assert.ok(
    panel.events.slice(thresholdOffset).some(e => e.t === 'notice' && /Compacting conversation history/i.test(e.message)),
    '128k profile must trigger threshold compaction before window exhaustion',
  );

  const postOffset = panel.events.length;
  nextHandler = () => sse([{ content: 'Post-compaction 128k turn succeeded.' }], 'stop', { prompt_tokens: 25_000, completion_tokens: 200 });
  panel.command({ t: 'prompt', text: 'Keep going after 128k compaction.' });
  assert.equal((await panel.wait('turn-end', postOffset)).isError, false);
  const postReq = harness.requests.at(-1)!;
  assert.ok((postReq.max_tokens ?? 0) >= 8_000, `expected healthy max_tokens after 128k compaction, got ${postReq.max_tokens}`);
});

test('Pi preserves active-turn signatures across tool-image reads, omits empty text on PDF-only prompts, persists retired PDFs across restart, and breaks doom loops', { timeout: 60_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(process.env.HOME!, 'pi-haiku-hardening-'));
  await registerProjectFolderAsync(project);
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));

  const samplePng = path.join(project, 'icon.png');
  fs.copyFileSync('build/icons/16x16.png', samplePng);
  const sampleMd = path.join(project, 'note.md');
  fs.writeFileSync(sampleMd, 'Short note.\n');

  const uploadApp = express();
  attachUploads(uploadApp);
  const uploader = uploadApp.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => uploader.once('listening', resolve));
  const addr = uploader.address();
  assert.ok(addr && typeof addr === 'object');
  const batches = new Set<string>();
  t.after(async () => {
    uploader.closeAllConnections();
    await new Promise<void>(resolve => uploader.close(() => resolve()));
    for (const dir of batches) fs.rmSync(dir, { recursive: true, force: true });
  });
  const upload = async (name: string, bytes: Uint8Array) => {
    const form = new FormData();
    form.set('folder', project);
    form.set('files', new Blob([new Uint8Array(bytes)]), name);
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/agent/attach`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const { files } = await res.json() as { files: { path: string }[] };
    batches.add(path.dirname(files[0]!.path));
    return files[0]!.path;
  };

  const profile: HostedAgentProfile = {
    id: 'claude-haiku-5-5',
    version: 1,
    displayName: 'Claude Haiku 5.5',
    contextTokenLimit: 1_000_000,
    outputTokenLimit: 32_000,
    isDefault: true,
  };

  let nextHandler: (req: WireRequest) => Response = () => sse([{ content: 'ok' }], 'stop');
  const harness = createLongContextHarness(t, {
    profile,
    handler: (req) => nextHandler(req),
  });

  const panel = await harness.openPanel(project, 'haiku-hardening-1');
  const { id } = await panel.wait('session-id');

  // 1. PDF-only prompt (empty text) must NOT emit an empty `{ type: 'text', text: '' }` block.
  const pdfPath = await upload('only.pdf', attachmentPdf());
  const t1Offset = panel.events.length;
  nextHandler = () => sse([{ content: 'Summarized PDF.' }], 'stop', { prompt_tokens: 15_000, completion_tokens: 120 });
  panel.command({ t: 'prompt', text: '', attachments: [pdfPath] });
  assert.equal((await panel.wait('turn-end', t1Offset)).isError, false);
  const pdfOnlyReq = harness.requests.at(-1)!;
  assert.match(JSON.stringify(pdfOnlyReq.messages!.at(-1)), /data:application\/pdf;base64,/);

  // 2. Overflow compaction retires answered PDF and persists that retirement across session restart.
  for (let i = 0; i < 3; i++) {
    const off = panel.events.length;
    nextHandler = () => sse([{ content: `Draft ${i}` }], 'stop', { prompt_tokens: 40_000 + i * 20_000, completion_tokens: 100 });
    panel.command({ t: 'prompt', text: `Turn ${i}: ${'Paragraph content for compaction history. '.repeat(900)}` });
    assert.equal((await panel.wait('turn-end', off)).isError, false);
  }
  const compactOff = panel.events.length;
  let compactCalls = 0;
  nextHandler = () => {
    compactCalls++;
    if (compactCalls === 1) {
      return Response.json({ error: { code: 'agent_context_too_large', message: 'Context too large' } }, { status: 400 });
    }
    if (compactCalls === 2) {
      return sse([{ content: 'Compacted summary covering only.pdf.' }], 'stop', { prompt_tokens: 20_000, completion_tokens: 150 });
    }
    return sse([{ content: 'Recovered after non-413 overflow.' }], 'stop', { prompt_tokens: 12_000, completion_tokens: 120 });
  };
  panel.command({ t: 'prompt', text: 'Continue without old PDF.' });
  assert.equal((await panel.wait('turn-end', compactOff)).isError, false);

  panel.close();
  await stopPiRuntime();

  // 3. After restart/resume:
  //    (a) retired PDF must stay retired (not resurrected from disk!)
  //    (b) reading a project PNG mid-turn emits a synthetic tool-image `user` message,
  //        yet must NOT strip the active turn's own valid thinking signature!
  const resumed = await harness.openPanel(project, 'haiku-hardening-2', id);
  const imgOff = resumed.events.length;
  let imgStep = 0;
  nextHandler = () => {
    imgStep++;
    if (imgStep === 1) {
      return sse([
        ...signedThinkingDelta('Inspecting icon.png now.', 'sig_active_img_read'),
        { tool_calls: [{ index: 0, id: 'toolu_png', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'icon.png' }) } }] },
      ], 'tool_calls', { prompt_tokens: 14_000, completion_tokens: 100 });
    }
    return sse([
      ...signedThinkingDelta('Saw the 16x16 icon.', 'sig_active_img_done'),
      { content: 'Inspected icon.png.' },
    ], 'stop', { prompt_tokens: 16_000, completion_tokens: 100 });
  };
  resumed.command({ t: 'prompt', text: 'Inspect icon.png.' });
  assert.equal((await resumed.wait('turn-end', imgOff)).isError, false);

  const afterImgReq = harness.requests.at(-1)!;
  assert.doesNotMatch(JSON.stringify(afterImgReq), /data:application\/pdf;base64,/, 'retired PDF must stay retired after session restart');
  const activeTurnSigs = afterImgReq.messages!
    .filter(m => m.role === 'assistant')
    .flatMap(m => m.reasoning_details ?? [])
    .map(d => d.signature);
  assert.deepEqual(activeTurnSigs, ['sig_active_img_read'], 'synthetic tool-image user message must not strip active-turn thinking signature');

  // 4. Doom-loop breaker stops 5 identical consecutive tool calls cleanly.
  const loopOff = resumed.events.length;
  let loopStep = 0;
  nextHandler = () => {
    loopStep++;
    if (loopStep <= 5) {
      return sse([
        { tool_calls: [{ index: 0, id: `toolu_loop_${loopStep}`, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'note.md' }) } }] },
      ], 'tool_calls', { prompt_tokens: 17_000, completion_tokens: 50 });
    }
    return sse([{ content: 'Stopped repeating.' }], 'stop', { prompt_tokens: 18_000, completion_tokens: 50 });
  };
  resumed.command({ t: 'prompt', text: 'Read note.md.' });
  assert.equal((await resumed.wait('turn-end', loopOff)).isError, false);
  const fifthResult = resumed.events.slice(loopOff).find(e => e.t === 'tool-result' && e.id === 'toolu_loop_5');
  assert.ok(fifthResult && fifthResult.t === 'tool-result' && fifthResult.isError);
  assert.match(fifthResult.content, /Stopped repeated identical read tool call/);
});
