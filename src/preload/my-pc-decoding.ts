// HoleA.I PC Bridge ("My PC"): the state main answers for the settings panel, read field by field.

import type { MyPcActivity, MyPcAgentGrant, MyPcServer, MyPcSettings, MyPcState } from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";

function fail(): never {
  throw new Error("Invalid My PC state.");
}

function text(value: unknown): string {
  return typeof value === "string" ? value : fail();
}

function flag(value: unknown): boolean {
  return typeof value === "boolean" ? value : fail();
}

function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : fail();
}

function grants(value: unknown): Map<string, MyPcAgentGrant> {
  if (!isDynamicRecord(value)) fail();
  const decoded = new Map<string, MyPcAgentGrant>();
  for (const [key, grant] of Object.entries(value)) {
    if (!isDynamicRecord(grant)) fail();
    decoded.set(key, { files: flag(grant.files), computer: flag(grant.computer) });
  }
  return decoded;
}

function settings(value: unknown): MyPcSettings {
  if (!isDynamicRecord(value)) fail();
  return {
    enabled: flag(value.enabled),
    deviceId: text(value.deviceId),
    name: text(value.name),
    dropFolder: text(value.dropFolder),
    readFolders: items(value.readFolders).map(text),
    agents: Object.fromEntries(grants(value.agents)),
  };
}

function server(value: unknown): MyPcServer {
  if (!isDynamicRecord(value)) fail();
  return {
    id: text(value.id),
    name: text(value.name),
    polling: flag(value.polling),
    lastError: value.lastError === null ? null : text(value.lastError),
    agents: items(value.agents).map((agent) =>
      isDynamicRecord(agent) ? { id: text(agent.id), name: text(agent.name) } : fail(),
    ),
  };
}

function activity(value: unknown): MyPcActivity {
  if (!isDynamicRecord(value)) fail();
  return {
    at: text(value.at),
    serverName: text(value.serverName),
    agentName: text(value.agentName),
    tool: text(value.tool),
    summary: text(value.summary),
    ok: flag(value.ok),
  };
}

export function decodeMyPcState(value: unknown): MyPcState {
  if (!isDynamicRecord(value)) fail();
  return {
    settings: settings(value.settings),
    paused: flag(value.paused),
    locked: flag(value.locked),
    computerAvailable: flag(value.computerAvailable),
    servers: items(value.servers).map(server),
    activity: items(value.activity).map(activity),
  };
}

export function decodeOptionalFolder(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new Error("Invalid folder.");
  return value;
}
