import type { ConversationSnapshot } from "@openbot/contracts/ipc";
import { describe, expect, it } from "vitest";
import {
  POST_UPDATE_MAX_PER_TURN,
  PROGRESS_UPDATE_ITEM_TYPE,
  type ProgressUpdateConversation,
  postProgressUpdate,
} from "./progress-update";

function conversation(): ProgressUpdateConversation & { snapshot: ConversationSnapshot; emitted: string[] } {
  const snapshot: ConversationSnapshot = {
    agentId: "cos",
    threadId: "t1",
    activeTurnId: "turn-1",
    revision: 0,
    messages: [],
  };
  const emitted: string[] = [];
  return {
    snapshot,
    emitted,
    ensureSnapshot: () => snapshot,
    emitConversation: (_snapshot, eventType) => {
      emitted.push(eventType ?? "");
    },
  };
}

const call = (callId: string, text: unknown = "Packaging the tool now.") => ({
  agentId: "cos",
  threadId: "t1",
  turnId: "turn-1",
  callId,
  arguments: { text },
});

describe("postProgressUpdate", () => {
  it("adds a visible assistant message to the running turn and publishes it", () => {
    const chat = conversation();
    const result = postProgressUpdate(chat, call("c1"));
    expect(result.success).toBe(true);
    expect(chat.snapshot.messages).toHaveLength(1);
    expect(chat.snapshot.messages[0]).toMatchObject({
      id: "update:turn-1:c1",
      turnId: "turn-1",
      author: "assistant",
      text: "Packaging the tool now.",
      status: "completed",
      itemType: PROGRESS_UPDATE_ITEM_TYPE,
    });
    expect(chat.emitted).toEqual(["response.progress-update"]);
  });

  it("shows a retried call once", () => {
    const chat = conversation();
    postProgressUpdate(chat, call("c1"));
    postProgressUpdate(chat, call("c1"));
    expect(chat.snapshot.messages).toHaveLength(1);
  });

  it("refuses empty or long text", () => {
    const chat = conversation();
    expect(postProgressUpdate(chat, call("c1", "  ")).success).toBe(false);
    expect(postProgressUpdate(chat, call("c2", "x".repeat(601))).success).toBe(false);
    expect(chat.snapshot.messages).toHaveLength(0);
  });

  it("caps the updates of one turn", () => {
    const chat = conversation();
    for (let index = 0; index < POST_UPDATE_MAX_PER_TURN; index += 1)
      expect(postProgressUpdate(chat, call(`c${index}`)).success).toBe(true);
    expect(postProgressUpdate(chat, call("extra")).success).toBe(false);
  });
});
