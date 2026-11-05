// HoleA.I PC Bridge: a signed-in desktop lends its files and screen to agents on the server.
//
// The desktop opens every exchange. It long-polls `poll` with what it allows, the host answers with
// the tool calls agents queued for it, and the desktop answers each call with `result`. Bytes move on
// two binary routes keyed by the call: `upload` takes one chunk of a file the desktop sends (a pulled
// file or a screenshot), `download` gives one range of a file the host sends to the PC. The server
// never connects into the PC, and the PC decides which agents, folders and apps an agent may reach.
import {
  adminRoute,
  boolean,
  count,
  empty,
  fields,
  identifier,
  list,
  nullable,
  type OptionalRouteCodec,
  string,
} from "./admin-wire";

export const DEVICE_TOOLS_CAPABILITY = "device-tools-v1";

export const DEVICE_TOOLS_ROUTES = {
  poll: "/v1/devices/poll",
  result: "/v1/devices/result",
  /** POST, raw bytes, `?requestId=&offset=`: one chunk of the file the desktop sends for a call. */
  upload: "/v1/devices/upload",
  /** GET, `?requestId=&offset=&length=`: one range of the file the host sends for a call. */
  download: "/v1/devices/download",
  /** GET: the devices that lend this host their PC, for the settings line. */
  list: "/v1/devices",
} as const;

/** The longest a poll waits on the host for a call before it answers with none. */
export const DEVICE_POLL_WAIT_MS = 25_000;
/** One chunk of a file in either direction. */
export const DEVICE_CHUNK_BYTES = 8 * 1024 * 1024;
/** The largest file that moves through the bridge in one call. */
export const DEVICE_FILE_MAX_BYTES = 20 * 1024 * 1024 * 1024;

export const DEVICE_TOOL_NAMES = [
  "pc_list_files",
  "pc_get_file",
  "pc_put_file",
  "pc_open_file",
  "pc_screenshot",
  "pc_computer",
] as const;
export type DeviceToolName = (typeof DEVICE_TOOL_NAMES)[number];

export interface DeviceAgentGrant {
  agentId: string;
  files: boolean;
  computer: boolean;
}

export interface DevicePollRequest {
  device: {
    deviceId: string;
    name: string;
    platform: string;
    agents: DeviceAgentGrant[];
    dropFolder: string;
    readFolders: string[];
    /** The screen is locked or the bridge is paused: the host answers "PC unavailable". */
    available: boolean;
    /** The computer-use tools this PC's driver offers, empty when it has none. */
    computerTools: string[];
  };
}

export interface DeviceCallRequest {
  requestId: string;
  agentId: string;
  agentName: string;
  tool: DeviceToolName;
  /** The tool arguments as JSON. */
  args: string;
  /** For `pc_put_file`: the file the desktop downloads with `download`. */
  file: { name: string; size: number } | null;
}

export interface DevicePollResponse {
  requests: DeviceCallRequest[];
}

export interface DeviceResultRequest {
  requestId: string;
  ok: boolean;
  text: string;
  /** A file the desktop sent with `upload` for this call: its name, type and full size. */
  file: { name: string; mimeType: string; size: number } | null;
}

export interface DeviceSummary {
  deviceId: string;
  name: string;
  platform: string;
  online: boolean;
  available: boolean;
  lastSeenAt: string;
  agents: DeviceAgentGrant[];
}

const grant = fields({ agentId: identifier, files: boolean, computer: boolean });

const pollRequest = fields({
  device: fields({
    deviceId: identifier,
    name: string(120),
    platform: string(32),
    agents: list(grant, 200),
    dropFolder: string(1024),
    readFolders: list(string(1024), 50),
    available: boolean,
    computerTools: list(string(128), 200),
  }),
});

const pollResponse = fields({
  requests: list(
    fields({
      requestId: identifier,
      agentId: identifier,
      agentName: string(200),
      tool: string(64),
      args: string(200_000),
      file: nullable(fields({ name: string(255), size: count })),
    }),
    50,
  ),
});

const resultRequest = fields({
  requestId: identifier,
  ok: boolean,
  text: string(200_000),
  file: nullable(fields({ name: string(255), mimeType: string(255), size: count })),
});

const summary = fields({
  deviceId: identifier,
  name: string(120),
  platform: string(32),
  online: boolean,
  available: boolean,
  lastSeenAt: string(64),
  agents: list(grant, 200),
});

export const DEVICE_TOOLS_CODECS: ReadonlyMap<string, OptionalRouteCodec> = new Map([
  [DEVICE_TOOLS_ROUTES.poll, adminRoute(pollRequest, pollResponse)],
  [DEVICE_TOOLS_ROUTES.result, adminRoute(resultRequest, empty)],
  // The request body is raw bytes, so its decoder never reads it.
  [DEVICE_TOOLS_ROUTES.upload, adminRoute(empty, fields({ received: count }))],
  // The response is the file range, which every transport carries as a file, not JSON.
  [DEVICE_TOOLS_ROUTES.download, adminRoute(empty, empty)],
  [DEVICE_TOOLS_ROUTES.list, adminRoute(empty, fields({ devices: list(summary, 20) }))],
]);
