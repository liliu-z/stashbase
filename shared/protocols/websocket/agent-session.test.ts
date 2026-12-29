import assert from "node:assert/strict";
import test from "node:test";

import {
  agentClientEventSchema,
  agentServerEventSchema,
  agentSessionConnectSchema,
  clampAgentServerEvent,
  isAgentQuestionToolCall,
} from "./agent-session.ts";

test("agent socket schemas accept lifecycle, transcript, and scope-retirement events", () => {
  for (const event of [
    { t: "ready" },
    { t: "session-id", id: "native-1" },
    { t: "session-id", id: "native-1", resumable: false },
    { t: "session-id", id: "native-1", resumable: true },
    { t: "turn-status", state: "retrying", message: "Connection lost.", attempt: 1, nextAt: 4000 },
    { t: "turn-status", state: "active" },
    { t: "turn-changes", turnId: "t1", files: [{ path: "/p/a.md", change: "edited", additions: 1, deletions: 0 }] },
    { t: "turn-changes", turnId: "t2", promptTurnId: "11111111-2222-4333-8444-555555555555", files: [{ path: "/p/a.md", change: "edited", additions: 1, deletions: 0 }] },
    { t: "text", delta: "hello" },
    { t: "exit", message: "Not logged in", failure: { kind: "auth-expired" } },
    { t: "exit", message: "Update StashBase", failure: { kind: "app-outdated" } },
    { t: "exit", reason: "scope-removed", folder: "/project/project" },
  ]) {
    assert.equal(agentServerEventSchema.safeParse(event).success, true);
  }
  assert.deepEqual(agentClientEventSchema.parse({ t: "close" }), { t: "close" });
  assert.equal(
    agentClientEventSchema.safeParse({
      t: "permission-reply",
      id: "ask-1",
      allow: true,
      answers: { "Which format?": "Summary, Detailed" },
    }).success,
    true,
  );
});

test("agent socket schemas reject contradictory scope and unrecognized wire events", () => {
  assert.equal(
    agentSessionConnectSchema.safeParse({
      agent: "codex",
      access: "auto",
      folder: "/project/project",
      scope: "unbound",
    }).success,
    false,
  );
  assert.equal(agentServerEventSchema.safeParse({ t: "mystery" }).success, false);
  assert.equal(
    agentServerEventSchema.safeParse({ t: "turn-status", state: "retrying", attempt: 0 }).success,
    false,
  );
  assert.equal(agentClientEventSchema.safeParse({ t: "close", extra: true }).success, false);
  assert.equal(
    agentClientEventSchema.safeParse({
      t: "permission-reply",
      id: "ask-1",
      allow: true,
      answers: { "Which format?": 1 },
    }).success,
    false,
  );
  assert.equal(
    agentSessionConnectSchema.safeParse({ agent: "codex", access: "auto" }).success,
    false,
  );
});

test("clampAgentServerEvent bounds oversized permission and error frames so they stay valid on the wire", () => {
  const oversizedPermission = clampAgentServerEvent({
    t: "permission",
    id: "p".repeat(800),
    toolUseId: "u".repeat(800),
    name: "n".repeat(800),
    title: "t".repeat(3_000),
    input: { command: "x".repeat(5_000) },
  });
  assert.equal(agentServerEventSchema.safeParse(oversizedPermission).success, true);

  const oversizedError = clampAgentServerEvent({
    t: "error",
    message: "e".repeat(3_500),
  });
  assert.equal(agentServerEventSchema.safeParse(oversizedError).success, true);

  const oversizedModels = clampAgentServerEvent({
    t: "models",
    models: [
      {
        id: "m".repeat(300),
        label: "L".repeat(700),
        description: "D".repeat(3_000),
        release: "R".repeat(300),
        supportedEfforts: Array.from({ length: 40 }, (_, i) => `e${i}-${"x".repeat(80)}`),
        defaultEffort: "e".repeat(100),
        isDefault: true,
      },
    ],
  });
  assert.equal(agentServerEventSchema.safeParse(oversizedModels).success, true);

  const questions = [{ question: "Continue?", options: [{ label: "Yes" }] }];
  assert.equal(isAgentQuestionToolCall("AskUserQuestion", { questions }), true);
  assert.equal(isAgentQuestionToolCall("FutureAskUser", { questions }), true);
  assert.equal(isAgentQuestionToolCall("Bash", { questions }), false);
  assert.equal(isAgentQuestionToolCall("PowerShell", { questions }), false);
  assert.equal(isAgentQuestionToolCall("mcp__stashbase__read_file", { questions }), false);
});
