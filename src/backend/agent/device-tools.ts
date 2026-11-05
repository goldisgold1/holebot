// HoleA.I PC Bridge, the agent half: the `pc_*` tools. Each one becomes a call that the member's
// desktop runs (see `device-bridge.ts`); what comes back is text, an image, or a file that lands in
// the agent's workspace. Nothing here decides what the PC allows: the desktop refuses what its owner
// did not tick, and the host only forwards.
import { mkdir, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { DEVICE_TOOL_NAMES, type DeviceToolName } from "@openbot/contracts/team-protocol/device-tools-v1";
import { z } from "zod";
import type { DynamicToolResult } from "../protocol";
import { type DeviceBridge, DeviceBridgeError, freePath, moveReceived } from "./device-bridge";

const path = z.string().trim().min(1).max(1024);

export const DEVICE_TOOL_DEFINITIONS = [
  {
    name: "pc_list_files",
    description:
      "List the files in a folder on the owner's PC (through HoleBot desktop, My PC). Only folders the owner allowed are readable; with no folder, lists the HoleBot drop folder. Returns names, sizes, dates and full paths.",
    shape: { folder: path.optional() },
  },
  {
    name: "pc_get_file",
    description:
      "Copy one file from the owner's PC into your workspace (folder pc-files), up to 20 GB, sent in resumable chunks. The path must be inside a folder the owner allowed. Returns the workspace path. Work on the copy with your own tools.",
    shape: { path },
  },
  {
    name: "pc_put_file",
    description:
      "Send one file from this server (an absolute path, or a path in your workspace) to the owner's PC, into the HoleBot drop folder (Downloads\\HoleBot) or a subfolder of it. Up to 20 GB, resumable. Never overwrites: a taken name gets (2). Returns where it was saved.",
    shape: {
      path,
      subfolder: z.string().trim().max(200).optional().describe("A subfolder of the drop folder, made if missing."),
    },
  },
  {
    name: "pc_open_file",
    description: "Open a file from the HoleBot drop folder on the owner's PC in its default app, for the owner to see.",
    shape: { path },
  },
  {
    name: "pc_screenshot",
    description:
      "Take a screenshot of the owner's PC screen (needs Computer use on the PC for you). Returns the image. Use it before pc_computer actions.",
    shape: {},
  },
  {
    name: "pc_computer",
    description:
      'Run one computer-use tool on the owner\'s PC (needs Computer use on the PC for you): read windows, click, type, press keys, scroll. Pass tool "list_tools" first to get the tools and their arguments. The owner sees an overlay and can stop you; password managers, banking, crypto, Windows security and sign-in screens are blocked. Never type passwords, card numbers or codes.',
    shape: {
      tool: z.string().trim().min(1).max(128),
      arguments: z.object({}).catchall(z.unknown()).optional(),
    },
  },
] as const satisfies readonly { name: DeviceToolName; description: string; shape: z.ZodRawShape }[];

export function isDeviceTool(name: string): name is DeviceToolName {
  return DEVICE_TOOL_NAMES.some((candidate) => candidate === name);
}

const jsonObject = z.looseObject({});

/** The arguments of any `pc_*` call, as the desktop reads them back from the wire. */
const deviceCallArgsSchema = z.object({
  folder: z.string().max(1024).optional(),
  path: z.string().max(1024).optional(),
  subfolder: z.string().max(200).optional(),
  tool: z.string().max(128).optional(),
  arguments: jsonObject.optional(),
});
export type DeviceCallArgs = z.infer<typeof deviceCallArgsSchema>;

export function parseDeviceCallArgs(json: string): DeviceCallArgs {
  return deviceCallArgsSchema.parse(JSON.parse(json));
}

const grantSchema = z.object({ agentId: z.string().min(1).max(128), files: z.boolean(), computer: z.boolean() });

export const devicePollRequestSchema = z.object({
  device: z.object({
    deviceId: z.string().min(1).max(128),
    name: z.string().max(120),
    platform: z.string().max(32),
    agents: z.array(grantSchema).max(200),
    dropFolder: z.string().max(1024),
    readFolders: z.array(z.string().max(1024)).max(50),
    available: z.boolean(),
    computerTools: z.array(z.string().max(128)).max(200),
  }),
});

export const deviceResultRequestSchema = z.object({
  requestId: z.string().min(1).max(128),
  ok: z.boolean(),
  text: z.string().max(200_000),
  file: z
    .object({ name: z.string().max(255), mimeType: z.string().max(255), size: z.number().int().min(0) })
    .nullable(),
});

export const devicePollResponseSchema = z.object({
  requests: z
    .array(
      z.object({
        requestId: z.string(),
        agentId: z.string(),
        agentName: z.string(),
        tool: z.enum(DEVICE_TOOL_NAMES),
        args: z.string(),
        file: z.object({ name: z.string(), size: z.number() }).nullable(),
      }),
    )
    .max(50),
});

/** The largest image a tool result carries inline; a larger one is saved to the workspace instead. */
const INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

function text(value: unknown, success = true): DynamicToolResult {
  return {
    success,
    contentItems: [{ type: "inputText", text: typeof value === "string" ? value : JSON.stringify(value) }],
  };
}

export interface DeviceToolCaller {
  agentId: string;
  agentName: string;
  workspacePath: string;
}

/** Runs one `pc_*` tool for an agent and answers what the agent reads. */
export async function runDeviceTool(
  bridge: DeviceBridge,
  caller: DeviceToolCaller,
  tool: DeviceToolName,
  rawArgs: unknown,
  signal?: AbortSignal,
): Promise<DynamicToolResult> {
  const definition = DEVICE_TOOL_DEFINITIONS.find((candidate) => candidate.name === tool);
  if (!definition) return text({ error: "Unknown PC tool." }, false);
  const parsed = z.strictObject(definition.shape).safeParse(rawArgs ?? {});
  if (!parsed.success) return text({ error: parsed.error.issues.map((issue) => issue.message).join("; ") }, false);
  const args = parsed.data;
  let sendPath: string | null = null;
  if (tool === "pc_put_file" && "path" in args) {
    const value = String(args.path);
    sendPath = isAbsolute(value) ? value : resolve(caller.workspacePath, value);
  }
  try {
    const result = await bridge.call(
      { agentId: caller.agentId, agentName: caller.agentName, tool, args, sendPath },
      signal,
    );
    if (!result.ok) {
      if (result.file) await rm(result.file.path, { force: true });
      return text({ error: result.text, device: result.deviceName }, false);
    }
    if (!result.file) return text(result.text);
    const file = result.file;
    if (file.mimeType.startsWith("image/") && file.size <= INLINE_IMAGE_BYTES && tool !== "pc_get_file") {
      const bytes = await readFile(file.path);
      await rm(file.path, { force: true });
      return {
        success: true,
        contentItems: [
          { type: "inputText", text: result.text || JSON.stringify({ status: "ok", device: result.deviceName }) },
          { type: "inputImage", imageUrl: `data:${file.mimeType};base64,${bytes.toString("base64")}` },
        ],
      };
    }
    const folder = join(caller.workspacePath, "pc-files");
    await mkdir(folder, { recursive: true });
    const target = await freePath(folder, file.name);
    await moveReceived(file.path, target);
    return text({ status: "saved", path: target, size: file.size, device: result.deviceName, note: result.text });
  } catch (error) {
    if (error instanceof DeviceBridgeError) return text({ error: error.message }, false);
    throw error;
  }
}

/** The instruction line for agents on a host that a PC can join. */
export const DEVICE_TOOLS_INSTRUCTION =
  'When the owner lends you their PC through HoleBot desktop (My PC), the openbot.pc_* tools reach it: pc_list_files, pc_get_file and pc_put_file move files (up to 20 GB) between this server and the PC, pc_open_file opens a sent file there, pc_screenshot and pc_computer use its screen. Find them with tool_search "pc". Use them only when a task needs the owner\'s PC; do everything else on this server. A tool answers when the PC is offline or the owner did not allow it: say so, do not retry in a loop.';
