import assert from "node:assert/strict";
import test from "node:test";

import {
  agentSessionListResponseSchema,
  agentSessionRenameRequestSchema,
  agentSessionReplaySchema,
} from "./agent-sessions.ts";

test("agent session history accepts scoped rows and protocol-v2 replay", () => {
  assert.deepEqual(
    agentSessionListResponseSchema.parse([
      {
        id: "session-1",
        title: "Research notes",
        lastModified: 1_725_000_000_000,
        hasContent: true,
        folder: "/project/research",
      },
    ]),
    [
      {
        id: "session-1",
        title: "Research notes",
        lastModified: 1_725_000_000_000,
        hasContent: true,
        folder: "/project/research",
      },
    ],
  );

  assert.equal(
    agentSessionReplaySchema.parse({
      protocol: 2,
      effort: null,
      messages: [
        { kind: "user", id: "user-1", text: "Summarize this folder." },
        { kind: "assistant", id: "assistant-1", text: "Here is the summary." },
        {
          kind: "tool",
          id: "tool-1",
          name: "Read",
          input: { path: "notes.md" },
          status: "done",
        },
        { kind: "notice", id: "notice-1", text: "Stopped before finishing." },
      ],
    }).messages.length,
    4,
  );
});

test("agent session history rejects malformed identities, versions, and rename payloads", () => {
  assert.equal(
    agentSessionListResponseSchema.safeParse([
      { id: "", title: "Invalid", lastModified: Date.now() },
    ]).success,
    false,
  );
  assert.equal(
    agentSessionListResponseSchema.safeParse([
      { id: "missing-content-state", title: "Invalid", lastModified: Date.now() },
    ]).success,
    false,
  );
  assert.equal(
    agentSessionReplaySchema.safeParse({ protocol: 1, effort: null, messages: [] }).success,
    false,
  );
  assert.equal(agentSessionRenameRequestSchema.safeParse({ title: "   " }).success, false);
});

test("agent session replay accepts optional passage locations and rejects malformed locators", () => {
  const parsed = agentSessionReplaySchema.parse({
    protocol: 2,
    effort: null,
    messages: [
      {
        kind: "user",
        id: "user-loc",
        text: "Review this clause.",
        attachments: [
          {
            path: "/project/contracts/msa.pdf",
            name: "msa.pdf",
            quote: "Liability cap.",
            location: { pdfPage: 4, pdfPageEnd: 5 },
          },
          {
            path: "/project/decks/roadmap.pptx",
            name: "roadmap.pptx",
            quote: "Q3 milestones",
            location: { slide: 3 },
          },
          {
            path: "/project/contracts/msa.docx",
            name: "msa.docx",
            quote: "Indemnification terms",
            location: { section: "Indemnification" },
          },
        ],
      },
    ],
  });
  assert.equal(parsed.messages.length, 1);

  assert.equal(
    agentSessionReplaySchema.safeParse({
      protocol: 2,
      effort: null,
      messages: [
        {
          kind: "user",
          id: "user-bad-loc",
          text: "Invalid page",
          attachments: [
            {
              path: "/project/contracts/msa.pdf",
              name: "msa.pdf",
              quote: "Text",
              location: { pdfPage: 0 },
            },
          ],
        },
      ],
    }).success,
    false,
  );
});
