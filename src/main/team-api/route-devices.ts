// HoleA.I PC Bridge: the routes a member's desktop uses to lend its files and screen to agents here.
// Frozen by `device-tools-v1`. Only owners and admins may lend a PC: what a desktop allows reaches
// every agent on this host. The registry in `device-bridge.ts` keeps each call to the member whose
// desktop picked it up.
import { DEVICE_CHUNK_BYTES, DEVICE_TOOLS_ROUTES } from "@openbot/contracts/team-protocol/device-tools-v1";
import type { z } from "zod";
import { DeviceBridgeError, deviceBridge } from "../../backend/agent/device-bridge";
import { devicePollRequestSchema, deviceResultRequestSchema } from "../../backend/agent/device-tools";
import { HttpError } from "./http-error";
import type { RouteOutcome, TeamApiRequestContext } from "./request-context";
import { readBinary, readJson } from "./request-helpers";
import { sendFileRange } from "./route-files";

function lender(context: TeamApiRequestContext): string {
  if (context.member.role !== "owner" && context.member.role !== "admin")
    throw new HttpError(403, "Only an owner or admin can lend a PC to the agents.");
  return context.member.id;
}

function parseOr400<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, "Invalid PC bridge request.");
  return parsed.data;
}

function bridgeError(error: unknown): never {
  if (error instanceof DeviceBridgeError) throw new HttpError(409, error.message);
  throw error;
}

function offsetParam(url: URL, name: string, required: boolean): number {
  const raw = url.searchParams.get(name);
  if (raw === null && !required) return 0;
  const value = raw === null ? Number.NaN : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, `A valid ${name} is required.`);
  return value;
}

function requestIdParam(url: URL): string {
  const value = url.searchParams.get("requestId") ?? "";
  if (!/^[0-9a-f-]{36}$/u.test(value)) throw new HttpError(400, "A valid requestId is required.");
  return value;
}

export async function routeDevices(context: TeamApiRequestContext): Promise<RouteOutcome> {
  const { method, url, request, response, json } = context;
  switch (url.pathname) {
    case DEVICE_TOOLS_ROUTES.list: {
      if (method !== "GET") return "unmatched";
      lender(context);
      return json(200, { devices: deviceBridge.list() });
    }
    case DEVICE_TOOLS_ROUTES.poll: {
      if (method !== "POST") return "unmatched";
      const memberId = lender(context);
      const body = await readJson(request);
      const device = parseOr400(devicePollRequestSchema, body).device;
      // A desktop that closes the poll early, or a transport that drops it, ends the wait.
      const closed = new AbortController();
      const onClose = () => closed.abort();
      response.once("close", onClose);
      try {
        const requests = await deviceBridge.poll(memberId, device, closed.signal).catch(bridgeError);
        return json(200, { requests });
      } finally {
        response.off("close", onClose);
      }
    }
    case DEVICE_TOOLS_ROUTES.result: {
      if (method !== "POST") return "unmatched";
      const memberId = lender(context);
      const body = await readJson(request);
      await deviceBridge.result(memberId, parseOr400(deviceResultRequestSchema, body)).catch(bridgeError);
      return json(200, {});
    }
    case DEVICE_TOOLS_ROUTES.upload: {
      if (method !== "POST") return "unmatched";
      const memberId = lender(context);
      const requestId = requestIdParam(url);
      const offset = offsetParam(url, "offset", true);
      const bytes = await readBinary(request, DEVICE_CHUNK_BYTES);
      const received = await deviceBridge.upload(memberId, requestId, offset, bytes).catch(bridgeError);
      return json(200, { received });
    }
    case DEVICE_TOOLS_ROUTES.download: {
      if (method !== "GET") return "unmatched";
      const memberId = lender(context);
      const requestId = requestIdParam(url);
      const offset = offsetParam(url, "offset", false);
      const length = Math.min(offsetParam(url, "length", false) || DEVICE_CHUNK_BYTES, DEVICE_CHUNK_BYTES);
      let file: ReturnType<typeof deviceBridge.download>;
      try {
        file = deviceBridge.download(memberId, requestId);
      } catch (error) {
        bridgeError(error);
      }
      return sendFileRange(response, file.path, file.name, offset, length);
    }
    default:
      return "unmatched";
  }
}
