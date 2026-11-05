// HoleA.I: `post_update`, a short message the user sees in the chat while the agent keeps working,
// like the Grok Bot app and Claude: answer first, then a line at each milestone, then the result.
// Text an agent writes between tool calls is commentary, folded into the turn's steps, so without
// this tool a long task looks silent until it ends.

import type { ConversationSnapshot } from "@openbot/contracts/ipc";
import { z } from "zod";
import type { DynamicToolResult } from "../protocol";

export const POST_UPDATE_TOOL = "post_update";
/** One chat line: an update is a sentence or two, never the report. */
export const POST_UPDATE_MAX_CHARS = 600;
/** More than this in one turn is narration; the rest go in the final answer. */
export const POST_UPDATE_MAX_PER_TURN = 12;
export const PROGRESS_UPDATE_ITEM_TYPE = "progress_update";

export const postUpdateToolShape = {
  text: z
    .string()
    .trim()
    .min(1)
    .max(POST_UPDATE_MAX_CHARS)
    .describe("One or two plain sentences: what you are about to do, or what you just finished and what is next."),
};

export const POST_UPDATE_TOOL_DEFINITION = {
  name: POST_UPDATE_TOOL,
  description:
    "Show the user a short message in the chat now, while you keep working. Use it first, before work that takes more than about a minute (what you are about to do), then at each milestone or every few minutes on long work (what is done, what is next). Do not use it for the final answer, for quick replies, or to repeat yourself. The user can reply while you work; their message reaches you at your next step.",
  shape: postUpdateToolShape,
} as const;

export interface ProgressUpdateConversation {
  ensureSnapshot(agentId: string, threadId: string | null): ConversationSnapshot;
  emitConversation(snapshot: ConversationSnapshot, eventType?: string, detail?: unknown): void;
}

function result(value: unknown, success = true): DynamicToolResult {
  return { success, contentItems: [{ type: "inputText", text: JSON.stringify(value) }] };
}

/**
 * Adds the update to the conversation as a finished assistant message of the running turn. The id
 * comes from the call, so a retried call shows one message.
 */
export function postProgressUpdate(
  conversation: ProgressUpdateConversation,
  input: { agentId: string; threadId: string; turnId: string; callId: string; arguments: unknown },
): DynamicToolResult {
  const parsed = z.strictObject(postUpdateToolShape).safeParse(input.arguments ?? {});
  if (!parsed.success)
    return result({ error: parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid update." }, false);
  const snapshot = conversation.ensureSnapshot(input.agentId, input.threadId);
  const messageId = `update:${input.turnId}:${input.callId}`;
  if (snapshot.messages.some((message) => message.id === messageId)) return result({ status: "shown", messageId });
  const posted = snapshot.messages.filter(
    (message) => message.turnId === input.turnId && message.itemType === PROGRESS_UPDATE_ITEM_TYPE,
  ).length;
  if (posted >= POST_UPDATE_MAX_PER_TURN)
    return result(
      { error: "Enough updates for this task. Keep working and put the rest in your final answer." },
      false,
    );
  snapshot.messages.push({
    id: messageId,
    turnId: input.turnId,
    author: "assistant",
    source: "assistant",
    text: parsed.data.text,
    createdAt: new Date().toISOString(),
    status: "completed",
    itemType: PROGRESS_UPDATE_ITEM_TYPE,
  });
  conversation.emitConversation(snapshot, "response.progress-update", { turnId: input.turnId, messageId });
  return result({ status: "shown", messageId });
}

/** The working style that replaces "do not stop only to report progress". */
export const PROGRESS_UPDATE_INSTRUCTION =
  "Talk like a teammate who keeps the user posted. For a quick question, just answer. Before work that takes more than about a minute, first call openbot.post_update with one short line saying what you will do, then start at once without waiting. On long work, call openbot.post_update at each milestone or about every three minutes with what is done and what is next; keep each update to one or two sentences and do not repeat earlier ones. End with your normal final answer holding the result. Messages the user sends while you work reach you at your next step: read them, adjust, and acknowledge them in your next update.";
