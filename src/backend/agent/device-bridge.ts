// HoleA.I PC Bridge, the host half: agents queue calls for a member's desktop, the desktop picks them
// up on its long poll and answers each one.
//
// The desktop states on every poll which agents it lends its files and its screen to; the host only
// routes. A call waits for an online desktop that lends the needed permission to the calling agent,
// and fails at once with a sentence the agent can repeat when there is none. A desktop counts as
// online while a poll is open or for a short grace after its last one, so the gap between two polls
// does not read as "offline".
//
// One process holds one bridge (`deviceBridge` below): the Team API route and the tool router share
// it without new plumbing through the services between them.
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  DEVICE_FILE_MAX_BYTES,
  DEVICE_POLL_WAIT_MS,
  type DeviceAgentGrant,
  type DeviceCallRequest,
  type DevicePollRequest,
  type DeviceResultRequest,
  type DeviceSummary,
  type DeviceToolName,
} from "@openbot/contracts/team-protocol/device-tools-v1";

/** How long after its last poll a desktop still counts as online. */
const ONLINE_GRACE_MS = 45_000;
/** How long a queued call waits for its desktop to pick it up. */
const PICKUP_TIMEOUT_MS = 30_000;
/** The deadline of an action on the PC, counted from the pickup. */
const ACTION_TIMEOUT_MS = 90_000;
/** The deadline of a file move, counted from the pickup. Big files take minutes. */
const FILE_TIMEOUT_MS = 60 * 60_000;
const MAX_DEVICES = 20;

export class DeviceBridgeError extends Error {}

interface DeviceState {
  memberId: string;
  info: DevicePollRequest["device"];
  lastSeenAt: number;
  openPolls: number;
  wake: Set<() => void>;
}

export interface DeviceCallFile {
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface DeviceCallResult {
  ok: boolean;
  text: string;
  /** A file the desktop sent for this call, in a temporary path the caller moves or reads. */
  file: DeviceCallFile | null;
  deviceName: string;
}

interface PendingCall {
  request: DeviceCallRequest;
  deviceId: string;
  memberId: string;
  /** For `pc_put_file`: the host file the desktop downloads. */
  sendPath: string | null;
  /** For files the desktop sends: where the chunks land. */
  receivePath: string;
  received: number;
  pickedUp: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: DeviceCallResult) => void;
  reject: (error: Error) => void;
}

const FILE_TOOLS: ReadonlySet<DeviceToolName> = new Set([
  "pc_list_files",
  "pc_get_file",
  "pc_put_file",
  "pc_open_file",
]);

export function deviceToolNeeds(tool: DeviceToolName): "files" | "computer" {
  return FILE_TOOLS.has(tool) ? "files" : "computer";
}

export class DeviceBridge {
  readonly #devices = new Map<string, DeviceState>();
  readonly #calls = new Map<string, PendingCall>();
  readonly #root: string;

  constructor(root = join(tmpdir(), "openbot-device-bridge")) {
    this.#root = root;
  }

  /** The desktops that lend anything to anyone, for the settings line and for `pc_*` errors. */
  list(): DeviceSummary[] {
    return [...this.#devices.entries()].map(([deviceId, device]) => ({
      deviceId,
      name: device.info.name,
      platform: device.info.platform,
      online: this.#online(device),
      available: device.info.available,
      lastSeenAt: new Date(device.lastSeenAt).toISOString(),
      agents: device.info.agents,
    }));
  }

  /** True when some online desktop lends this agent the permission the tool needs. */
  reachable(agentId: string, tool: DeviceToolName): boolean {
    return this.#pick(agentId, deviceToolNeeds(tool)) !== null;
  }

  /** The grants of the online desktops for one agent, for its instructions. */
  grantsFor(agentId: string): { files: boolean; computer: boolean } {
    let files = false;
    let computer = false;
    for (const device of this.#devices.values()) {
      if (!this.#online(device)) continue;
      const grant = device.info.agents.find((candidate) => candidate.agentId === agentId);
      files ||= grant?.files ?? false;
      computer ||= grant?.computer ?? false;
    }
    return { files, computer };
  }

  /**
   * One long poll. It records what the desktop lends, then answers the calls queued for it, waiting up
   * to `DEVICE_POLL_WAIT_MS` for one. Calls for an agent the desktop no longer lends fail here.
   */
  async poll(memberId: string, info: DevicePollRequest["device"], signal?: AbortSignal): Promise<DeviceCallRequest[]> {
    let device = this.#devices.get(info.deviceId);
    if (device && device.memberId !== memberId) throw new DeviceBridgeError("This device belongs to another member.");
    if (!device) {
      if (this.#devices.size >= MAX_DEVICES) this.#dropOldestOffline();
      device = { memberId, info, lastSeenAt: Date.now(), openPolls: 0, wake: new Set() };
      this.#devices.set(info.deviceId, device);
    }
    device.info = info;
    device.lastSeenAt = Date.now();
    this.#failRevoked(info.deviceId, device);
    let ready = this.#take(info.deviceId);
    if (ready.length || signal?.aborted) return ready;
    device.openPolls += 1;
    try {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          device.wake.delete(done);
          resolve();
        };
        const timer = setTimeout(done, DEVICE_POLL_WAIT_MS);
        signal?.addEventListener("abort", done, { once: true });
        device.wake.add(done);
      });
    } finally {
      device.openPolls -= 1;
      device.lastSeenAt = Date.now();
    }
    ready = this.#take(info.deviceId);
    return ready;
  }

  /**
   * Queues one call for the desktop that lends this agent the permission, and waits for its answer.
   * `sendPath` is a host file the desktop downloads (for `pc_put_file`).
   */
  call(
    input: { agentId: string; agentName: string; tool: DeviceToolName; args: unknown; sendPath?: string | null },
    signal?: AbortSignal,
  ): Promise<DeviceCallResult> {
    const needs = deviceToolNeeds(input.tool);
    const picked = this.#pick(input.agentId, needs);
    if (!picked) {
      const known = [...this.#devices.values()];
      const reason = !known.length
        ? "No PC is connected. Vincent's HoleBot desktop must be open with My PC turned on."
        : known.some((device) => this.#online(device))
          ? known.some((device) => this.#online(device) && !device.info.available)
            ? "The PC is unavailable right now (screen locked or My PC paused)."
            : `The PC does not allow this agent to use its ${needs === "files" ? "files" : "screen"}. Vincent can turn it on in HoleBot desktop, Settings, My PC.`
          : "The PC is offline (HoleBot desktop closed or asleep).";
      return Promise.reject(new DeviceBridgeError(reason));
    }
    const [deviceId, device] = picked;
    return (async () => {
      let sendSize = 0;
      if (input.sendPath) {
        const info = await stat(input.sendPath).catch(() => null);
        if (!info?.isFile()) throw new DeviceBridgeError("That server file does not exist.");
        if (info.size > DEVICE_FILE_MAX_BYTES) throw new DeviceBridgeError("That file is over the 20 GB limit.");
        sendSize = info.size;
      }
      await mkdir(this.#root, { recursive: true });
      const requestId = randomUUID();
      const request: DeviceCallRequest = {
        requestId,
        agentId: input.agentId,
        agentName: input.agentName,
        tool: input.tool,
        args: JSON.stringify(input.args ?? {}),
        file: input.sendPath ? { name: basename(input.sendPath), size: sendSize } : null,
      };
      return await new Promise<DeviceCallResult>((resolve, reject) => {
        const pending: PendingCall = {
          request,
          deviceId,
          memberId: device.memberId,
          sendPath: input.sendPath ?? null,
          receivePath: join(this.#root, `${requestId}.part`),
          received: 0,
          pickedUp: false,
          timer: setTimeout(
            () => this.#fail(requestId, "Your PC did not pick up the request (HoleBot desktop busy or offline)."),
            PICKUP_TIMEOUT_MS,
          ),
          resolve,
          reject,
        };
        this.#calls.set(requestId, pending);
        const abort = () => this.#fail(requestId, "The call was cancelled.");
        if (signal?.aborted) return abort();
        signal?.addEventListener("abort", abort, { once: true });
        for (const wake of [...device.wake]) wake();
      });
    })();
  }

  /** The desktop's answer to one call. */
  async result(memberId: string, input: DeviceResultRequest): Promise<void> {
    const pending = this.#owned(memberId, input.requestId);
    this.#calls.delete(input.requestId);
    clearTimeout(pending.timer);
    const deviceName = this.#devices.get(pending.deviceId)?.info.name ?? "PC";
    if (!input.file) {
      await rm(pending.receivePath, { force: true });
      pending.resolve({ ok: input.ok, text: input.text, file: null, deviceName });
      return;
    }
    if (pending.received !== input.file.size) {
      await rm(pending.receivePath, { force: true });
      pending.resolve({
        ok: false,
        text: `The file arrived incomplete (${pending.received} of ${input.file.size} bytes).`,
        file: null,
        deviceName,
      });
      return;
    }
    pending.resolve({
      ok: input.ok,
      text: input.text,
      file: {
        path: pending.receivePath,
        name: safeFileName(input.file.name),
        mimeType: input.file.mimeType,
        size: input.file.size,
      },
      deviceName,
    });
  }

  /**
   * One chunk of the file the desktop sends for a call. Chunks come in order; a chunk at an offset that
   * already arrived is a retry and is accepted again, so a resumed upload repeats nothing.
   */
  async upload(memberId: string, requestId: string, offset: number, bytes: Uint8Array): Promise<number> {
    const pending = this.#owned(memberId, requestId);
    if (offset > pending.received) throw new DeviceBridgeError(`Expected offset ${pending.received}.`);
    if (offset + bytes.byteLength > DEVICE_FILE_MAX_BYTES) throw new DeviceBridgeError("The file is over 20 GB.");
    const handle = await open(pending.receivePath, offset === 0 && pending.received === 0 ? "w" : "r+");
    try {
      await handle.write(bytes, 0, bytes.byteLength, offset);
      await handle.truncate(offset + bytes.byteLength);
    } finally {
      await handle.close();
    }
    pending.received = offset + bytes.byteLength;
    this.#extend(pending);
    return pending.received;
  }

  /** The host file a `pc_put_file` call sends, for the download route. */
  download(memberId: string, requestId: string): { path: string; name: string } {
    const pending = this.#owned(memberId, requestId);
    if (!pending.sendPath) throw new DeviceBridgeError("This call sends no file.");
    this.#extend(pending);
    return { path: pending.sendPath, name: basename(pending.sendPath) };
  }

  #owned(memberId: string, requestId: string): PendingCall {
    const pending = this.#calls.get(requestId);
    if (!pending || pending.memberId !== memberId || !pending.pickedUp)
      throw new DeviceBridgeError("That call is not waiting for this device.");
    return pending;
  }

  #extend(pending: PendingCall): void {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(
      () => this.#fail(pending.request.requestId, "Your PC took too long to answer."),
      deviceToolNeeds(pending.request.tool) === "files" ? FILE_TIMEOUT_MS : ACTION_TIMEOUT_MS,
    );
  }

  #take(deviceId: string): DeviceCallRequest[] {
    const ready: DeviceCallRequest[] = [];
    for (const pending of this.#calls.values()) {
      if (pending.deviceId !== deviceId || pending.pickedUp) continue;
      pending.pickedUp = true;
      this.#extend(pending);
      ready.push(pending.request);
      if (ready.length === 50) break;
    }
    return ready;
  }

  #fail(requestId: string, reason: string): void {
    const pending = this.#calls.get(requestId);
    if (!pending) return;
    this.#calls.delete(requestId);
    clearTimeout(pending.timer);
    void rm(pending.receivePath, { force: true });
    pending.reject(new DeviceBridgeError(reason));
  }

  #failRevoked(deviceId: string, device: DeviceState): void {
    for (const pending of [...this.#calls.values()]) {
      if (pending.deviceId !== deviceId) continue;
      const needs = deviceToolNeeds(pending.request.tool);
      const grant = device.info.agents.find((candidate) => candidate.agentId === pending.request.agentId);
      if (!grant?.[needs]) this.#fail(pending.request.requestId, "Vincent turned this off on the PC.");
      else if (!device.info.available && !pending.pickedUp)
        this.#fail(pending.request.requestId, "The PC is unavailable right now (screen locked or My PC paused).");
    }
  }

  #pick(agentId: string, needs: "files" | "computer"): [string, DeviceState] | null {
    let best: [string, DeviceState] | null = null;
    for (const entry of this.#devices.entries()) {
      const device = entry[1];
      if (!this.#online(device) || !device.info.available) continue;
      const grant = device.info.agents.find((candidate: DeviceAgentGrant) => candidate.agentId === agentId);
      if (!grant?.[needs]) continue;
      if (needs === "computer" && device.info.computerTools.length === 0) continue;
      if (!best || device.lastSeenAt > best[1].lastSeenAt) best = entry;
    }
    return best;
  }

  #online(device: DeviceState): boolean {
    return device.openPolls > 0 || Date.now() - device.lastSeenAt < ONLINE_GRACE_MS;
  }

  #dropOldestOffline(): void {
    let oldest: string | null = null;
    let at = Number.POSITIVE_INFINITY;
    for (const [id, device] of this.#devices) {
      if (!this.#online(device) && device.lastSeenAt < at) {
        oldest = id;
        at = device.lastSeenAt;
      }
    }
    if (oldest) this.#devices.delete(oldest);
    else throw new DeviceBridgeError("Too many devices are connected.");
  }
}

/** A name for a file from the PC that cannot climb out of the folder it is saved in. */
export function safeFileName(name: string): string {
  const cleaned = basename(name.replace(/\\/gu, "/"))
    .replace(/[<>:"|?*]/gu, "_")
    .replace(/\p{Cc}/gu, "_")
    .trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned.slice(0, 200) : "file";
}

/** A path in `folder` for `name` that no file holds yet: `name (2).ext`, `name (3).ext`, ... */
export async function freePath(folder: string, name: string): Promise<string> {
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = join(folder, index === 1 ? name : `${stem} (${index})${extension}`);
    if (!(await stat(candidate).catch(() => null))) return candidate;
  }
  return join(folder, `${stem}-${randomUUID()}${extension}`);
}

/** Moves a received file to its place, across devices when the temporary folder is on another one. */
export async function moveReceived(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch {
    await pipeline(createReadStream(from), createWriteStream(to, { flags: "wx" }));
    await rm(from, { force: true });
  }
}

export const deviceBridge = new DeviceBridge();
