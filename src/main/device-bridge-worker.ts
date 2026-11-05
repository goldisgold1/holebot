// HoleA.I PC Bridge, the desktop half ("My PC"): lends this PC's files and screen to agents on the
// servers this member owns or administers.
//
// It long-polls each such server on `device-tools-v1` and runs the calls agents queue for it. This
// side enforces every limit: off by default, only the agents ticked here, only the folders listed
// here, files arrive only in the drop folder, a locked screen answers "unavailable", and computer use
// refuses password managers, banking and crypto apps, Windows security and sign-in screens. The
// server only asks.
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ServerSummary } from "@openbot/contracts/ipc";
import {
  DEVICE_CHUNK_BYTES,
  DEVICE_TOOLS_CAPABILITY,
  DEVICE_TOOLS_ROUTES,
  type DeviceCallRequest,
  type DevicePollRequest,
  type DeviceResultRequest,
} from "@openbot/contracts/team-protocol/device-tools-v1";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import type { Effect } from "effect";
import { z } from "zod";
import { type DeviceCallArgs, devicePollResponseSchema, parseDeviceCallArgs } from "../backend/agent/device-tools";
import { runCauseEffect } from "../backend/effect-boundary";

const logger = createOpenBotLogger("device-bridge");

const savedSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  deviceId: z.string().min(1).max(128).optional(),
  name: z.string().max(120).optional(),
  dropFolder: z.string().max(1024).optional(),
  readFolders: z.array(z.string().max(1024)).max(50).optional(),
  agents: z.record(z.string(), z.object({ files: z.boolean(), computer: z.boolean() })).optional(),
});

/** The parts of an MCP tool answer the bridge reads. */
const toolAnswerSchema = z.object({
  content: z
    .array(
      z.looseObject({
        type: z.string(),
        text: z.string().optional(),
        data: z.string().optional(),
        mimeType: z.string().optional(),
      }),
    )
    .optional(),
  isError: z.boolean().optional(),
});

/** What a poll may take on the wire: the host's wait plus room for a slow relay. */
const POLL_TIMEOUT_MS = 45_000;
const CHUNK_TIMEOUT_MS = 5 * 60_000;
const CHUNK_RETRIES = 4;
const RETRY_DELAY_MS = 3_000;
const MAX_LISTED_FILES = 500;
const ACTIVITY_LIMIT = 200;
/** Agents' actions wait this long after the owner last used the mouse or keyboard. */
const USER_ACTIVE_PAUSE_MS = 3_000;

/** Apps a remote agent may never drive, matched against window titles, app names and arguments. */
const BLOCKED_APPS = [
  /1password/iu,
  /bitwarden/iu,
  /lastpass/iu,
  /dashlane/iu,
  /keepass/iu,
  /\bbank/iu,
  /paypal/iu,
  /coinbase/iu,
  /binance/iu,
  /metamask/iu,
  /ledger live/iu,
  /exodus/iu,
  /trust wallet/iu,
  /windows security/iu,
  /user account control/iu,
  /consent\.exe/iu,
  /credential/iu,
  /\bsign[ -]?in\b/iu,
  /\blog[ -]?in\b/iu,
  /password/iu,
  /systemsettings/iu,
  /\bsettings\b.*windows|windows.*\bsettings\b/iu,
];

export interface DeviceAgentSetting {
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
  agents: Record<string, DeviceAgentSetting>;
}

export interface MyPcActivity {
  at: string;
  serverName: string;
  agentName: string;
  tool: string;
  summary: string;
  ok: boolean;
}

export interface MyPcState {
  settings: MyPcSettings;
  paused: boolean;
  locked: boolean;
  computerAvailable: boolean;
  servers: { id: string; name: string; polling: boolean; lastError: string | null }[];
  activity: MyPcActivity[];
}

export interface DeviceBridgeRemotes {
  list(): ServerSummary[];
  supportsCapability(serverId: string, capability: typeof DEVICE_TOOLS_CAPABILITY): boolean;
  request<T>(
    serverId: string,
    path: string,
    decoder: (value: unknown) => T,
    init?: { method?: string; body?: unknown; timeoutMs?: number },
  ): Effect.Effect<T, { readonly cause: unknown }>;
  deviceFetch(
    serverId: string,
    path: string,
    query: Record<string, string>,
    body: Uint8Array | null,
    timeoutMs: number,
  ): Effect.Effect<{ status: number; bytes: Uint8Array; text: string }, { readonly cause: unknown }>;
}

export interface ComputerUseDriver {
  /** The stdio MCP command that reaches the daemon (through the action tap), or null when it is not running. */
  mcpServerConfig(): {
    command: string;
    args: string[];
    env: { key: string; value: string }[];
    envPassthrough: string[];
  } | null;
}

export interface DeviceBridgeWorkerOptions {
  remotes: DeviceBridgeRemotes;
  driver: ComputerUseDriver;
  userDataPath: string;
  downloadsPath: string;
  homePath: string;
  platform: NodeJS.Platform;
  /** A PNG of the primary display. */
  screenshot(): Promise<{ png: Uint8Array; width: number; height: number }>;
  openPath(path: string): Promise<string>;
  /** The seconds since the owner last used the mouse or keyboard. */
  idleSeconds(): number;
  /** Shows that an agent uses the PC, with a way to stop it. */
  notifyActive(agentName: string, serverName: string): void;
  onChanged(state: MyPcState): void;
}

function defaultSettings(downloadsPath: string): MyPcSettings {
  return {
    enabled: false,
    deviceId: randomUUID(),
    name: `${hostname()} (HoleBot)`.slice(0, 120),
    dropFolder: join(downloadsPath, "HoleBot"),
    readFolders: [],
    agents: {},
  };
}

class CallFailure extends Error {}

export class DeviceBridgeWorker {
  readonly #options: DeviceBridgeWorkerOptions;
  readonly #file: string;
  #settings: MyPcSettings;
  #paused = false;
  #locked = false;
  #stopped = false;
  readonly #loops = new Map<string, { controller: AbortController; lastError: string | null }>();
  readonly #activity: MyPcActivity[] = [];
  #mcp: { client: Client; transport: StdioClientTransport; key: string } | null = null;
  #mcpTools: { name: string; description?: string; inputSchema?: unknown }[] | null = null;
  /** One driver at a time: computer calls run one after another. */
  #computerQueue: Promise<unknown> = Promise.resolve();
  #lastNotice = new Map<string, number>();

  constructor(options: DeviceBridgeWorkerOptions) {
    this.#options = options;
    this.#file = join(options.userDataPath, "my-pc.json");
    this.#settings = defaultSettings(options.downloadsPath);
  }

  async start(): Promise<void> {
    try {
      const saved = savedSettingsSchema.parse(JSON.parse(await readFile(this.#file, "utf8")));
      this.#settings = { ...this.#settings, ...saved, agents: { ...this.#settings.agents, ...saved.agents } };
    } catch {
      await this.#save();
    }
    this.refresh();
  }

  stop(): void {
    this.#stopped = true;
    for (const loop of this.#loops.values()) loop.controller.abort();
    this.#loops.clear();
    void this.#closeMcp();
  }

  state(): MyPcState {
    const servers = this.#options.remotes
      .list()
      .filter((server) => this.#eligible(server, false))
      .map((server) => ({
        id: server.id,
        name: server.name,
        polling: this.#loops.has(server.id),
        lastError: this.#loops.get(server.id)?.lastError ?? null,
      }));
    return {
      settings: structuredClone(this.#settings),
      paused: this.#paused,
      locked: this.#locked,
      computerAvailable: this.#options.driver.mcpServerConfig() !== null,
      servers,
      activity: [...this.#activity],
    };
  }

  async update(next: Partial<Omit<MyPcSettings, "deviceId">>): Promise<MyPcState> {
    const merged: MyPcSettings = { ...this.#settings, ...next, deviceId: this.#settings.deviceId };
    merged.name = merged.name.trim().slice(0, 120) || this.#settings.name;
    merged.dropFolder = merged.dropFolder.trim() || join(this.#options.downloadsPath, "HoleBot");
    merged.readFolders = [...new Set(merged.readFolders.map((folder) => folder.trim()).filter(Boolean))].slice(0, 50);
    this.#settings = merged;
    await this.#save();
    this.refresh();
    this.#changed();
    return this.state();
  }

  /** Stop: ends every running agent call at once and pauses the bridge until it is resumed. */
  setPaused(paused: boolean): void {
    this.#paused = paused;
    if (paused) void this.#closeMcp();
    this.#changed();
  }

  setLocked(locked: boolean): void {
    this.#locked = locked;
    this.#changed();
  }

  /** Starts a poll for each eligible server and ends the others. Called when servers change. */
  refresh(): void {
    if (this.#stopped) return;
    const wanted = new Set(
      this.#settings.enabled
        ? this.#options.remotes
            .list()
            .filter((server) => this.#eligible(server, true))
            .map((server) => server.id)
        : [],
    );
    for (const [serverId, loop] of this.#loops) {
      if (!wanted.has(serverId)) {
        loop.controller.abort();
        this.#loops.delete(serverId);
      }
    }
    for (const serverId of wanted) {
      if (this.#loops.has(serverId)) continue;
      const loop: { controller: AbortController; lastError: string | null } = {
        controller: new AbortController(),
        lastError: null,
      };
      this.#loops.set(serverId, loop);
      void this.#pollLoop(serverId, loop);
    }
  }

  #eligible(server: ServerSummary, needsOnline: boolean): boolean {
    return (
      server.kind === "remote" &&
      (server.role === "owner" || server.role === "admin") &&
      (!needsOnline ||
        (server.state === "online" && this.#options.remotes.supportsCapability(server.id, DEVICE_TOOLS_CAPABILITY)))
    );
  }

  async #pollLoop(serverId: string, loop: { controller: AbortController; lastError: string | null }): Promise<void> {
    const signal = loop.controller.signal;
    while (!signal.aborted && !this.#stopped) {
      try {
        const response = await runCauseEffect(
          this.#options.remotes.request(
            serverId,
            DEVICE_TOOLS_ROUTES.poll,
            (value) => devicePollResponseSchema.parse(value),
            { method: "POST", body: this.#pollBody(serverId), timeoutMs: POLL_TIMEOUT_MS },
          ),
        );
        if (loop.lastError) {
          loop.lastError = null;
          this.#changed();
        }
        for (const call of response.requests) void this.#run(serverId, call);
      } catch (error) {
        if (signal.aborted) return;
        const message = errorText(error);
        if (loop.lastError !== message) {
          loop.lastError = message;
          logger.warn("My PC poll failed", { serverId, error: toLogValue(error) });
          this.#changed();
        }
        await delay(10_000, signal);
      }
    }
  }

  #pollBody(serverId: string): DevicePollRequest {
    const prefix = `${serverId}/`;
    const agents = Object.entries(this.#settings.agents)
      .filter(([key, grant]) => key.startsWith(prefix) && (grant.files || grant.computer))
      .map(([key, grant]) => ({ agentId: key.slice(prefix.length), files: grant.files, computer: grant.computer }))
      .slice(0, 200);
    return {
      device: {
        deviceId: this.#settings.deviceId,
        name: this.#settings.name,
        platform: this.#options.platform,
        agents,
        dropFolder: this.#settings.dropFolder,
        readFolders: this.#readRoots().slice(0, 50),
        available: !this.#paused && !this.#locked,
        // The host only needs to know that this PC can drive its screen; the tools are listed on demand.
        computerTools: this.#options.driver.mcpServerConfig() ? ["computer"] : [],
      },
    };
  }

  #grant(serverId: string, agentId: string): DeviceAgentSetting {
    return this.#settings.agents[`${serverId}/${agentId}`] ?? { files: false, computer: false };
  }

  async #run(serverId: string, call: DeviceCallRequest): Promise<void> {
    const server = this.#options.remotes.list().find((candidate) => candidate.id === serverId);
    const serverName = server?.name ?? "server";
    let result: Omit<DeviceResultRequest, "requestId">;
    try {
      if (this.#paused || this.#locked)
        throw new CallFailure("The PC is unavailable right now (screen locked or My PC paused).");
      const args = parseDeviceCallArgs(call.args);
      const grant = this.#grant(serverId, call.agentId);
      if (call.tool === "pc_screenshot" || call.tool === "pc_computer") {
        if (!grant.computer) throw new CallFailure("The owner did not allow this agent to use the PC screen.");
        this.#notice(call.agentName, serverName);
        result = await this.#serial(() => this.#computer(serverId, call, args));
      } else {
        if (!grant.files) throw new CallFailure("The owner did not allow this agent to use the PC files.");
        result = await this.#files(serverId, call, args);
      }
    } catch (error) {
      result = {
        ok: false,
        text: error instanceof CallFailure ? error.message : `The PC could not do that: ${errorText(error)}`,
        file: null,
      };
    }
    this.#record({
      at: new Date().toISOString(),
      serverName,
      agentName: call.agentName,
      tool: call.tool,
      summary: summarize(call, result),
      ok: result.ok,
    });
    try {
      await runCauseEffect(
        this.#options.remotes.request(serverId, DEVICE_TOOLS_ROUTES.result, () => null, {
          method: "POST",
          body: { requestId: call.requestId, ...result },
          timeoutMs: 30_000,
        }),
      );
    } catch (error) {
      logger.warn("My PC result was not delivered", { tool: call.tool, error: toLogValue(error) });
    }
  }

  // ---- Files -------------------------------------------------------------------------------------

  #readRoots(): string[] {
    return [this.#settings.dropFolder, ...this.#settings.readFolders];
  }

  /** The real path of `input` when it lies inside one of `roots`, after links are followed. */
  async #inside(input: string, roots: string[], mustExist = true): Promise<string> {
    const candidate = isAbsolute(input) ? resolve(input) : resolve(this.#settings.dropFolder, input);
    let real: string;
    try {
      real = await realpath(candidate);
    } catch {
      if (mustExist) throw new CallFailure(`Not found on the PC: ${input}`);
      real = candidate;
    }
    for (const root of roots) {
      const realRoot = await realpath(root).catch(() => null);
      if (realRoot && within(realRoot, real)) return real;
    }
    throw new CallFailure(`That path is outside the folders the owner allowed. Allowed: ${roots.join("; ")}`);
  }

  async #files(
    serverId: string,
    call: DeviceCallRequest,
    args: DeviceCallArgs,
  ): Promise<Omit<DeviceResultRequest, "requestId">> {
    await mkdir(this.#settings.dropFolder, { recursive: true });
    switch (call.tool) {
      case "pc_list_files": {
        const folder = await this.#inside(
          typeof args.folder === "string" ? args.folder : this.#settings.dropFolder,
          this.#readRoots(),
        );
        const entries = await readdir(folder, { withFileTypes: true });
        const listed = [];
        for (const entry of entries.slice(0, MAX_LISTED_FILES)) {
          const path = join(folder, entry.name);
          const info = await stat(path).catch(() => null);
          listed.push({
            name: entry.name,
            path,
            type: entry.isDirectory() ? "folder" : "file",
            size: info?.size ?? null,
            modified: info?.mtime.toISOString() ?? null,
          });
        }
        return {
          ok: true,
          text: JSON.stringify({
            folder,
            entries: listed,
            truncated: entries.length > MAX_LISTED_FILES,
            allowedFolders: this.#readRoots(),
          }),
          file: null,
        };
      }
      case "pc_get_file": {
        const path = await this.#inside(String(args.path ?? ""), this.#readRoots());
        const info = await stat(path);
        if (!info.isFile()) throw new CallFailure("That path is a folder, not a file.");
        await this.#upload(serverId, call.requestId, path, info.size);
        return {
          ok: true,
          text: `Sent ${basename(path)} (${info.size} bytes) from the PC.`,
          file: { name: basename(path), mimeType: mimeFor(path), size: info.size },
        };
      }
      case "pc_put_file": {
        if (!call.file) throw new CallFailure("The server sent no file.");
        const subfolder = typeof args.subfolder === "string" ? args.subfolder.trim() : "";
        const folder = subfolder ? resolve(this.#settings.dropFolder, subfolder) : this.#settings.dropFolder;
        if (!within(resolve(this.#settings.dropFolder), folder))
          throw new CallFailure("The subfolder must stay inside the HoleBot drop folder.");
        await mkdir(folder, { recursive: true });
        await this.#inside(folder, [this.#settings.dropFolder]);
        const target = await freePath(folder, safeName(call.file.name));
        await this.#download(serverId, call.requestId, target, call.file.size);
        return { ok: true, text: JSON.stringify({ status: "saved", path: target, size: call.file.size }), file: null };
      }
      case "pc_open_file": {
        const path = await this.#inside(String(args.path ?? ""), [this.#settings.dropFolder]);
        const error = await this.#options.openPath(path);
        if (error) throw new CallFailure(error);
        return { ok: true, text: `Opened ${basename(path)} on the PC.`, file: null };
      }
      default:
        throw new CallFailure("Unknown PC tool.");
    }
  }

  async #upload(serverId: string, requestId: string, path: string, size: number): Promise<void> {
    const handle = await open(path, "r");
    try {
      let offset = 0;
      if (size === 0) await this.#chunk(serverId, requestId, 0, new Uint8Array(0));
      while (offset < size) {
        const length = Math.min(DEVICE_CHUNK_BYTES, size - offset);
        const buffer = new Uint8Array(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        if (bytesRead !== length) throw new CallFailure("The file changed while it was sent.");
        await this.#chunk(serverId, requestId, offset, buffer);
        offset += length;
      }
    } finally {
      await handle.close();
    }
  }

  async #chunk(serverId: string, requestId: string, offset: number, bytes: Uint8Array): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < CHUNK_RETRIES; attempt += 1) {
      if (this.#paused) throw new CallFailure("The owner stopped the transfer.");
      try {
        const response = await runCauseEffect(
          this.#options.remotes.deviceFetch(
            serverId,
            DEVICE_TOOLS_ROUTES.upload,
            { requestId, offset: String(offset) },
            bytes,
            CHUNK_TIMEOUT_MS,
          ),
        );
        if (response.status === 200) return;
        lastError = new Error(response.text || `HTTP ${response.status}`);
        if (response.status === 409 || response.status === 403) break;
      } catch (error) {
        lastError = error;
      }
      await delay(RETRY_DELAY_MS * (attempt + 1));
    }
    throw new CallFailure(`The upload stopped at ${offset} bytes: ${errorText(lastError)}`);
  }

  async #download(serverId: string, requestId: string, target: string, size: number): Promise<void> {
    const part = `${target}.holebot-part`;
    const handle = await open(part, "w");
    try {
      let offset = 0;
      while (offset < size) {
        if (this.#paused) throw new CallFailure("The owner stopped the transfer.");
        let bytes: Uint8Array | null = null;
        let lastError: unknown;
        for (let attempt = 0; attempt < CHUNK_RETRIES && !bytes; attempt += 1) {
          try {
            const response = await runCauseEffect(
              this.#options.remotes.deviceFetch(
                serverId,
                DEVICE_TOOLS_ROUTES.download,
                { requestId, offset: String(offset), length: String(DEVICE_CHUNK_BYTES) },
                null,
                CHUNK_TIMEOUT_MS,
              ),
            );
            if (response.status === 200 && response.bytes.byteLength > 0) bytes = response.bytes;
            else {
              lastError = new Error(response.text || `HTTP ${response.status}`);
              if (response.status === 409 || response.status === 403) break;
              await delay(RETRY_DELAY_MS * (attempt + 1));
            }
          } catch (error) {
            lastError = error;
            await delay(RETRY_DELAY_MS * (attempt + 1));
          }
        }
        if (!bytes) throw new CallFailure(`The download stopped at ${offset} bytes: ${errorText(lastError)}`);
        await handle.write(bytes, 0, bytes.byteLength, offset);
        offset += bytes.byteLength;
      }
    } catch (error) {
      await handle.close();
      await rm(part, { force: true });
      throw error;
    }
    await handle.close();
    await rename(part, target);
  }

  // ---- Computer use ------------------------------------------------------------------------------

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#computerQueue.then(run, run);
    this.#computerQueue = next.catch(() => undefined);
    return next;
  }

  #notice(agentName: string, serverName: string): void {
    const key = `${serverName}/${agentName}`;
    const last = this.#lastNotice.get(key) ?? 0;
    if (Date.now() - last < 60_000) return;
    this.#lastNotice.set(key, Date.now());
    this.#options.notifyActive(agentName, serverName);
  }

  async #waitForIdleUser(): Promise<void> {
    for (let index = 0; index < 20; index += 1) {
      if (this.#options.idleSeconds() * 1000 >= USER_ACTIVE_PAUSE_MS) return;
      await delay(USER_ACTIVE_PAUSE_MS);
    }
  }

  async #computer(
    serverId: string,
    call: DeviceCallRequest,
    args: DeviceCallArgs,
  ): Promise<Omit<DeviceResultRequest, "requestId">> {
    if (call.tool === "pc_screenshot") {
      const shot = await this.#options.screenshot();
      return this.#sendImage(
        serverId,
        call.requestId,
        shot.png,
        "image/png",
        `Screenshot ${shot.width}x${shot.height}.`,
      );
    }
    const tool = String(args.tool ?? "");
    const toolArgs = args.arguments ?? {};
    const client = await this.#mcpClient();
    if (tool === "list_tools") {
      const tools = await this.#listTools(client);
      return {
        ok: true,
        text: JSON.stringify(
          tools.map((entry) => ({ name: entry.name, description: entry.description, inputSchema: entry.inputSchema })),
        ),
        file: null,
      };
    }
    const tools = await this.#listTools(client);
    if (!tools.some((entry) => entry.name === tool))
      throw new CallFailure(`No computer-use tool named ${tool}. Call list_tools.`);
    const blocked = blockedMention(JSON.stringify(toolArgs));
    if (blocked) throw new CallFailure(`Blocked on this PC: agents may not touch ${blocked}.`);
    if (this.#paused) throw new CallFailure("The owner stopped computer use.");
    await this.#waitForIdleUser();
    const answer = toolAnswerSchema.parse(await client.callTool({ name: tool, arguments: toolArgs }));
    const texts = (answer.content ?? []).filter((item) => item.type === "text").map((item) => item.text ?? "");
    const joined = texts.join("\n").slice(0, 150_000);
    const image = (answer.content ?? []).find((item) => item.type === "image" && item.data);
    if (image?.data) {
      return this.#sendImage(
        serverId,
        call.requestId,
        Buffer.from(image.data, "base64"),
        image.mimeType ?? "image/png",
        joined,
        !answer.isError,
      );
    }
    return { ok: !answer.isError, text: joined || (answer.isError ? "The action failed." : "Done."), file: null };
  }

  async #sendImage(
    serverId: string,
    requestId: string,
    bytes: Uint8Array,
    mimeType: string,
    text: string,
    ok = true,
  ): Promise<Omit<DeviceResultRequest, "requestId">> {
    let offset = 0;
    if (bytes.byteLength === 0) await this.#chunk(serverId, requestId, 0, bytes);
    while (offset < bytes.byteLength) {
      const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + DEVICE_CHUNK_BYTES));
      await this.#chunk(serverId, requestId, offset, slice);
      offset += slice.byteLength;
    }
    const extension = mimeType === "image/jpeg" ? "jpg" : "png";
    return { ok, text, file: { name: `pc-screen.${extension}`, mimeType, size: bytes.byteLength } };
  }

  async #mcpClient(): Promise<Client> {
    const config = this.#options.driver.mcpServerConfig();
    if (!config)
      throw new CallFailure("Computer use is not set up on this PC (HoleBot desktop, Settings, Computer use).");
    const key = JSON.stringify([config.command, config.args]);
    if (this.#mcp?.key === key) return this.#mcp.client;
    await this.#closeMcp();
    const passthrough = Object.fromEntries(
      config.envPassthrough.flatMap((name) => {
        const value = process.env[name];
        return value === undefined ? [] : [[name, value]];
      }),
    );
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: {
        ...getDefaultEnvironment(),
        ...passthrough,
        ...Object.fromEntries(config.env.map(({ key: name, value }) => [name, value])),
      },
      stderr: "ignore",
    });
    const client = new Client({ name: "holebot-my-pc", version: "1" }, { capabilities: {} });
    await client.connect(transport);
    this.#mcp = { client, transport, key };
    this.#mcpTools = null;
    return client;
  }

  async #listTools(client: Client): Promise<{ name: string; description?: string; inputSchema?: unknown }[]> {
    if (this.#mcpTools) return this.#mcpTools;
    const listed = await client.listTools();
    this.#mcpTools = listed.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
    return this.#mcpTools;
  }

  async #closeMcp(): Promise<void> {
    const current = this.#mcp;
    this.#mcp = null;
    this.#mcpTools = null;
    if (!current) return;
    await current.client.close().catch(() => undefined);
    await current.transport.close().catch(() => undefined);
  }

  // ---- State -------------------------------------------------------------------------------------

  #record(entry: MyPcActivity): void {
    this.#activity.unshift(entry);
    this.#activity.length = Math.min(this.#activity.length, ACTIVITY_LIMIT);
    void writeFile(
      join(this.#options.userDataPath, "my-pc-activity.json"),
      JSON.stringify(this.#activity, null, 1),
    ).catch(() => undefined);
    this.#changed();
  }

  async #save(): Promise<void> {
    await mkdir(this.#options.userDataPath, { recursive: true });
    await writeFile(this.#file, JSON.stringify(this.#settings, null, 2));
  }

  #changed(): void {
    this.#options.onChanged(this.state());
  }
}

function within(root: string, path: string): boolean {
  const relation = relative(root, path);
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation) && !relation.startsWith(`..${sep}`));
}

function blockedMention(text: string): string | null {
  for (const pattern of BLOCKED_APPS) {
    const match = text.match(pattern);
    if (match) return match[0];
  }
  return null;
}

function safeName(name: string): string {
  const cleaned = basename(name.replace(/\\/gu, "/"))
    .replace(/[<>:"|?*]/gu, "_")
    .replace(/\p{Cc}/gu, "_")
    .trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned.slice(0, 200) : "file";
}

async function freePath(folder: string, name: string): Promise<string> {
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = join(folder, index === 1 ? name : `${stem} (${index})${extension}`);
    const taken = await stat(candidate).catch(() => null);
    const partTaken = await stat(`${candidate}.holebot-part`).catch(() => null);
    if (!taken && !partTaken) return candidate;
  }
  return join(folder, `${stem}-${randomUUID()}${extension}`);
}

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
};

function mimeFor(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function summarize(call: DeviceCallRequest, result: Omit<DeviceResultRequest, "requestId">): string {
  let args: DeviceCallArgs = {};
  try {
    args = parseDeviceCallArgs(call.args);
  } catch {
    // A summary of a call whose arguments do not parse names no subject.
  }
  const subject =
    call.tool === "pc_computer"
      ? String(args.tool ?? "")
      : call.tool === "pc_put_file"
        ? (call.file?.name ?? "")
        : String(args.path ?? args.folder ?? "");
  return `${subject}${result.ok ? "" : ` (failed: ${result.text.slice(0, 160)})`}`.slice(0, 300);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "cause" in error) return errorText(error.cause);
  return String(error);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
