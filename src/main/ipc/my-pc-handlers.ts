// HoleA.I PC Bridge ("My PC"): the settings panel's view of what this desktop lends server agents.

import type { MyPcAgentGrant, MyPcState, MyPcUpdate } from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { TEAM_API_ROUTES } from "@openbot/contracts/team-api-routes";
import type { BrowserWindow } from "electron";
import { runCauseEffect } from "../../backend/effect-boundary";
import type { DeviceBridgeWorker } from "../device-bridge-worker";
import type { RemoteServerManager } from "../remote-server-manager";
import { handler, type IpcGroupHandlers, payloadHandler } from "./define-ipc-group";

export interface MyPcIpcDependencies {
  myPc: Pick<DeviceBridgeWorker, "state" | "update" | "setPaused">;
  remoteServers: Pick<RemoteServerManager, "request">;
  chooseFolder: (parent: BrowserWindow | null) => Promise<string | null>;
  getMainWindow: () => BrowserWindow | null;
  openActivityLog: () => Promise<void>;
}

function parseUpdate(value: unknown): MyPcUpdate {
  if (!isDynamicRecord(value)) throw new Error("Invalid My PC update.");
  const update: MyPcUpdate = {};
  if (typeof value.enabled === "boolean") update.enabled = value.enabled;
  if (typeof value.name === "string") update.name = value.name.slice(0, 120);
  if (typeof value.dropFolder === "string") update.dropFolder = value.dropFolder.slice(0, 1024);
  if (Array.isArray(value.readFolders))
    update.readFolders = value.readFolders
      .filter((folder): folder is string => typeof folder === "string")
      .slice(0, 50);
  if (isDynamicRecord(value.agents)) {
    const agents: Record<string, MyPcAgentGrant> = {};
    for (const [key, grant] of Object.entries(value.agents)) {
      if (key.length > 300 || !isDynamicRecord(grant)) continue;
      agents[key] = { files: grant.files === true, computer: grant.computer === true };
    }
    update.agents = agents;
  }
  return update;
}

function parsePaused(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Invalid pause.");
  return value;
}

export function myPcIpcHandlers({
  myPc,
  remoteServers,
  chooseFolder,
  getMainWindow,
  openActivityLog,
}: MyPcIpcDependencies): Pick<IpcGroupHandlers, "myPc"> {
  /** The worker's state with each server's agents, read from that server. */
  const withAgents = async (): Promise<MyPcState> => {
    const state = myPc.state();
    const servers = await Promise.all(
      state.servers.map(async (server) => {
        const agents = await runCauseEffect(
          remoteServers.request(server.id, TEAM_API_ROUTES.agents.all, (value) =>
            Array.isArray(value)
              ? value.flatMap((agent) =>
                  isDynamicRecord(agent) && typeof agent.id === "string" && typeof agent.name === "string"
                    ? [{ id: agent.id, name: agent.name }]
                    : [],
                )
              : [],
          ),
        ).catch(() => []);
        return { ...server, agents };
      }),
    );
    return { ...state, servers };
  };
  return {
    myPc: {
      getState: handler(withAgents),
      update: payloadHandler(parseUpdate, async (update) => {
        await myPc.update(update);
        return withAgents();
      }),
      setPaused: payloadHandler(parsePaused, async (paused) => {
        myPc.setPaused(paused);
        return withAgents();
      }),
      chooseFolder: handler(() => chooseFolder(getMainWindow())),
      openActivityLog: handler(openActivityLog),
    },
  };
}
