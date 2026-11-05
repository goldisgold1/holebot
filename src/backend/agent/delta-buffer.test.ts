import type { AgentEvent, ConversationSnapshot } from "@openbot/contracts/ipc";
import { describe, expect, it } from "vitest";
import type { OpenBotDatabase } from "../openbot-database";
import { reasoningText } from "../protocol";
import type { ConversationRuntime } from "./conversation-runtime";
import { DeltaBuffer } from "./delta-buffer";

function buffer(itemType?: "commentary") {
  const snapshot: ConversationSnapshot = {
    agentId: "cleaner",
    threadId: "t1",
    activeTurnId: "turn-1",
    revision: 0,
    messages: [
      {
        id: "m1",
        turnId: "turn-1",
        author: "assistant",
        text: "",
        createdAt: "2026-11-05T11:15:13.964Z",
        status: "streaming",
        ...(itemType ? { itemType } : {}),
      },
    ],
  };
  const events: AgentEvent[] = [];
  const conversation: Pick<ConversationRuntime, "ensureSnapshot"> = { ensureSnapshot: () => snapshot };
  const database: Pick<OpenBotDatabase, "persistStreamingMessage"> = { persistStreamingMessage: () => 1 };
  const deltas = new DeltaBuffer({
    conversation,
    database,
    hooks: { emit: (event) => events.push(event) },
  });
  deltas.buffer({
    agentId: "cleaner",
    externalThreadId: "x1",
    publicThreadId: "t1",
    turnId: "turn-1",
    messageId: "m1",
    text: "Let me check the folder.",
    createdAt: "2026-11-05T11:15:13.964Z",
  });
  deltas.flushTurn("turn-1");
  return events;
}

describe("DeltaBuffer", () => {
  it("marks streamed thinking so a client never draws it as a reply", () => {
    expect(buffer("commentary")[0]).toMatchObject({ type: "conversation-delta", itemType: "commentary" });
  });

  it("leaves a reply unmarked", () => {
    const [event] = buffer();
    expect(event).toMatchObject({ type: "conversation-delta", delta: "Let me check the folder." });
    expect(event && "itemType" in event).toBe(false);
  });
});

describe("reasoningText", () => {
  it("reads the summary parts that Pi (OpenRouter) sends", () => {
    expect(reasoningText({ type: "reasoning", summary: [{ type: "summary_text", text: "Checking the zip." }] })).toBe(
      "Checking the zip.",
    );
  });

  it("still reads string summaries, and falls back to the item text", () => {
    expect(reasoningText({ summary: ["a", "b"] })).toBe("a\n\nb");
    expect(reasoningText({ text: "plain" })).toBe("plain");
  });
});
