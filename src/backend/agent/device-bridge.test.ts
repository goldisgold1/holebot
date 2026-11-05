import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceCallRequest, DevicePollRequest } from "@openbot/contracts/team-protocol/device-tools-v1";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeviceBridge, DeviceBridgeError, freePath, safeFileName } from "./device-bridge";
import { runDeviceTool } from "./device-tools";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "device-bridge-test-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function device(overrides: Partial<DevicePollRequest["device"]> = {}): DevicePollRequest["device"] {
  return {
    deviceId: "pc-1",
    name: "Vincent's PC",
    platform: "win32",
    agents: [{ agentId: "cos", files: true, computer: false }],
    dropFolder: "C:\\Users\\V\\Downloads\\HoleBot",
    readFolders: [],
    available: true,
    computerTools: [],
    ...overrides,
  };
}

/** The one call a poll answered. */
async function only(polled: Promise<DeviceCallRequest[]>): Promise<DeviceCallRequest> {
  const requests = await polled;
  expect(requests).toHaveLength(1);
  const [request] = requests;
  if (!request) throw new Error("The poll answered no call.");
  return request;
}

/** Registers the device with a poll that returns at once because the signal is already aborted. */
async function register(bridge: DeviceBridge, info = device()): Promise<void> {
  const controller = new AbortController();
  controller.abort();
  await bridge.poll("owner-1", info, controller.signal);
}

describe("DeviceBridge", () => {
  it("fails at once when no PC is connected", async () => {
    const bridge = new DeviceBridge(root);
    await expect(bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_list_files", args: {} })).rejects.toThrow(
      /No PC is connected/u,
    );
  });

  it("refuses an agent the PC does not lend, and computer use without the grant", async () => {
    const bridge = new DeviceBridge(root);
    await register(bridge);
    await expect(
      bridge.call({ agentId: "rosie", agentName: "Rosie", tool: "pc_list_files", args: {} }),
    ).rejects.toThrow(/does not allow this agent/u);
    await expect(bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_screenshot", args: {} })).rejects.toThrow(
      /does not allow this agent to use its screen/u,
    );
  });

  it("answers a locked PC as unavailable", async () => {
    const bridge = new DeviceBridge(root);
    await register(bridge, device({ available: false }));
    await expect(bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_list_files", args: {} })).rejects.toThrow(
      /unavailable/u,
    );
  });

  it("hands a queued call to the waiting poll and resolves it with the result", async () => {
    const bridge = new DeviceBridge(root);
    await register(bridge);
    const polled = bridge.poll("owner-1", device());
    const call = bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_list_files", args: { folder: "x" } });
    const request = await only(polled);
    expect(request).toMatchObject({ agentId: "cos", tool: "pc_list_files", args: '{"folder":"x"}', file: null });
    await bridge.result("owner-1", { requestId: request.requestId, ok: true, text: "listed", file: null });
    await expect(call).resolves.toMatchObject({ ok: true, text: "listed", file: null, deviceName: "Vincent's PC" });
  });

  it("keeps calls to the member whose PC picked them up", async () => {
    const bridge = new DeviceBridge(root);
    await register(bridge);
    const polled = bridge.poll("owner-1", device());
    const call = bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_list_files", args: {} });
    const request = await only(polled);
    await expect(
      bridge.result("someone-else", { requestId: request.requestId, ok: true, text: "x", file: null }),
    ).rejects.toBeInstanceOf(DeviceBridgeError);
    await expect(bridge.poll("someone-else", device())).rejects.toThrow(/another member/u);
    await bridge.result("owner-1", { requestId: request.requestId, ok: false, text: "no", file: null });
    await expect(call).resolves.toMatchObject({ ok: false });
  });

  it("fails a call when the owner turns the agent off while it runs", async () => {
    const bridge = new DeviceBridge(root);
    await register(bridge);
    const polled = bridge.poll("owner-1", device());
    const call = bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_list_files", args: {} });
    await only(polled);
    await register(bridge, device({ agents: [] }));
    await expect(call).rejects.toThrow(/turned this off/u);
  });

  it("takes a file in chunks, accepts a repeated chunk, and refuses a gap", async () => {
    const bridge = new DeviceBridge(root);
    await register(bridge);
    const polled = bridge.poll("owner-1", device());
    const call = bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_get_file", args: { path: "a.txt" } });
    const request = await only(polled);
    const id = request.requestId;
    expect(await bridge.upload("owner-1", id, 0, new TextEncoder().encode("hello "))).toBe(6);
    // A retry of the same chunk after a dropped answer.
    expect(await bridge.upload("owner-1", id, 0, new TextEncoder().encode("hello "))).toBe(6);
    await expect(bridge.upload("owner-1", id, 20, new Uint8Array(1))).rejects.toThrow(/Expected offset 6/u);
    expect(await bridge.upload("owner-1", id, 6, new TextEncoder().encode("world"))).toBe(11);
    await bridge.result("owner-1", {
      requestId: id,
      ok: true,
      text: "sent",
      file: { name: "../../a.txt", mimeType: "text/plain", size: 11 },
    });
    const result = await call;
    expect(result.file?.name).toBe("a.txt");
    if (!result.file) throw new Error("No file arrived.");
    expect(await readFile(result.file.path, "utf8")).toBe("hello world");
  });

  it("reports an incomplete upload instead of saving it", async () => {
    const bridge = new DeviceBridge(root);
    await register(bridge);
    const polled = bridge.poll("owner-1", device());
    const call = bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_get_file", args: { path: "a" } });
    const request = await only(polled);
    await bridge.upload("owner-1", request.requestId, 0, new Uint8Array(3));
    await bridge.result("owner-1", {
      requestId: request.requestId,
      ok: true,
      text: "sent",
      file: { name: "a", mimeType: "text/plain", size: 10 },
    });
    await expect(call).resolves.toMatchObject({ ok: false, file: null });
  });

  it("serves the file of a pc_put_file call for download", async () => {
    const bridge = new DeviceBridge(root);
    const source = join(root, "report.pdf");
    await writeFile(source, "pdf");
    await register(bridge);
    const polled = bridge.poll("owner-1", device());
    const call = bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_put_file", args: {}, sendPath: source });
    const request = await only(polled);
    expect(request.file).toEqual({ name: "report.pdf", size: 3 });
    expect(bridge.download("owner-1", request.requestId)).toEqual({ path: source, name: "report.pdf" });
    await bridge.result("owner-1", { requestId: request.requestId, ok: true, text: "saved", file: null });
    await expect(call).resolves.toMatchObject({ ok: true });
  });

  it("cancels a call when its signal aborts", async () => {
    const bridge = new DeviceBridge(root);
    await register(bridge);
    const controller = new AbortController();
    const call = bridge.call({ agentId: "cos", agentName: "COS", tool: "pc_list_files", args: {} }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(call).rejects.toThrow(/cancelled/u);
  });
});

describe("runDeviceTool", () => {
  it("answers an offline PC as a tool failure the agent can read", async () => {
    const bridge = new DeviceBridge(root);
    const result = await runDeviceTool(
      bridge,
      { agentId: "cos", agentName: "COS", workspacePath: root },
      "pc_list_files",
      {},
    );
    expect(result.success).toBe(false);
    expect(result.contentItems[0]).toMatchObject({ type: "inputText" });
    expect(JSON.stringify(result)).toMatch(/No PC is connected/u);
  });

  it("refuses arguments outside the tool schema", async () => {
    const bridge = new DeviceBridge(root);
    const result = await runDeviceTool(
      bridge,
      { agentId: "cos", agentName: "COS", workspacePath: root },
      "pc_get_file",
      {
        path: "",
      },
    );
    expect(result.success).toBe(false);
  });

  it("saves a pulled file into the agent workspace", async () => {
    const bridge = new DeviceBridge(join(root, "tmp"));
    await register(bridge);
    const polled = bridge.poll("owner-1", device());
    const running = runDeviceTool(
      bridge,
      { agentId: "cos", agentName: "COS", workspacePath: join(root, "ws") },
      "pc_get_file",
      { path: "C:\\a\\clip.mp4" },
    );
    const request = await only(polled);
    await bridge.upload("owner-1", request.requestId, 0, new Uint8Array([1, 2, 3]));
    await bridge.result("owner-1", {
      requestId: request.requestId,
      ok: true,
      text: "sent",
      file: { name: "clip.mp4", mimeType: "video/mp4", size: 3 },
    });
    const result = await running;
    expect(result.success).toBe(true);
    const item = result.contentItems[0];
    if (item?.type !== "inputText") throw new Error("No text result.");
    const saved = join(root, "ws", "pc-files", "clip.mp4");
    expect(JSON.parse(item.text)).toMatchObject({ status: "saved", path: saved });
    expect([...(await readFile(saved))]).toEqual([1, 2, 3]);
  });
});

describe("file names", () => {
  it("keeps a name from climbing out of its folder", () => {
    expect(safeFileName("../../etc/passwd")).toBe("passwd");
    expect(safeFileName("..\\..\\x.txt")).toBe("x.txt");
    expect(safeFileName("..")).toBe("file");
    expect(safeFileName('a<b>:"c".txt')).toBe("a_b___c_.txt");
  });

  it("never overwrites", async () => {
    await writeFile(join(root, "a.txt"), "");
    await writeFile(join(root, "a (2).txt"), "");
    expect(await freePath(root, "a.txt")).toBe(join(root, "a (3).txt"));
    expect(await freePath(root, "b.txt")).toBe(join(root, "b.txt"));
  });
});
