// HoleA.I PC Bridge ("My PC"): what the desktop lends server agents, as the settings panel sees it.

export interface MyPcAgentGrant {
  files: boolean;
  computer: boolean;
}

export interface MyPcSettings {
  enabled: boolean;
  deviceId: string;
  name: string;
  dropFolder: string;
  readFolders: string[];
  /** Keyed `serverId/agentId`. */
  agents: Record<string, MyPcAgentGrant>;
}

export interface MyPcActivity {
  at: string;
  serverName: string;
  agentName: string;
  tool: string;
  summary: string;
  ok: boolean;
}

export interface MyPcServer {
  id: string;
  name: string;
  polling: boolean;
  lastError: string | null;
  agents: { id: string; name: string }[];
}

export interface MyPcState {
  settings: MyPcSettings;
  paused: boolean;
  locked: boolean;
  computerAvailable: boolean;
  servers: MyPcServer[];
  activity: MyPcActivity[];
}

export interface MyPcUpdate {
  enabled?: boolean;
  name?: string;
  dropFolder?: string;
  readFolders?: string[];
  agents?: Record<string, MyPcAgentGrant>;
}
