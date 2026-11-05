// HoleA.I: chat media over plain HTTPS, the way ChatGPT and Claude serve it.
//
// Without this, every image and video a device shows goes whole through the WebRTC file channel:
// original size, one ordered channel, nothing on screen until the last byte and the hash check.
// A 7 MB frame or a 20 MB Reel took a minute on a phone. When the host has a public address
// (`OPENBOT_PUBLIC_MEDIA_URL`, e.g. https://bot.example.com/media, with Caddy sending /media/* to
// `OPENBOT_PUBLIC_MEDIA_PORT` in this container), a device asks the Team API for a signed link
// (`GET /v1/attachments/:id/link`, member auth as usual) and then loads the file straight from Caddy:
//
// - images come as a JPEG preview (longest side 1600 px), made once and kept on disk;
// - the original (images, videos, anything) supports Range, so a video starts at once and seeks;
// - links are HMAC-signed with a secret that never leaves this host and expire within two days.
//   The expiry is rounded to a day so a device's HTTP cache keeps working for that day.
//
// A host without the two variables answers 404 for the link and devices use the WebRTC path.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { app, nativeImage } from "electron";
import { runCauseEffect } from "../backend/effect-boundary";
import type { MailboxStore } from "../backend/mailbox-store";

const logger = createOpenBotLogger("public-media");

type Mailbox = Pick<MailboxStore, "resolveAttachment">;
type Variant = "preview" | "original";

export interface PublicMediaLink {
  url: string;
  previewUrl: string;
  previewMimeType: string;
  mimeType: string;
  width?: number;
  height?: number;
  expiresAt: number;
}

const PREVIEW_EDGE = 1600;
const PREVIEW_QUALITY = 82;
/** Smaller images are their own preview. */
const PREVIEW_MIN_BYTES = 400 * 1024;
const PREVIEW_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/bmp"]);
const DAY = 86_400;

function base(): string | null {
  const value = process.env.OPENBOT_PUBLIC_MEDIA_URL?.trim().replace(/\/+$/u, "");
  return value?.startsWith("https://") ? value : null;
}

function port(): number | null {
  const value = Number(process.env.OPENBOT_PUBLIC_MEDIA_PORT);
  return Number.isInteger(value) && value > 0 && value < 65_536 ? value : null;
}

let secretValue: Buffer | null = null;
async function secret(): Promise<Buffer> {
  if (secretValue) return secretValue;
  const path = join(app.getPath("userData"), "public-media-secret");
  try {
    const stored = Buffer.from((await readFile(path, "utf8")).trim(), "hex");
    if (stored.length === 32) {
      secretValue = stored;
      return stored;
    }
  } catch {
    // Made below.
  }
  const made = randomBytes(32);
  await writeFile(path, made.toString("hex"), { mode: 0o600 });
  secretValue = made;
  return made;
}

function signature(key: Buffer, id: string, variant: Variant, exp: number): string {
  return createHmac("sha256", key).update(`${id}\n${variant}\n${exp}`).digest("base64url");
}

function previewDir(): string {
  return join(app.getPath("userData"), "attachment-previews");
}

function safe(id: string): string {
  return id.replace(/[^\w.-]/gu, "_");
}

interface Preview {
  path: string;
  mimeType: string;
  width?: number;
  height?: number;
}

const making = new Map<string, Promise<Preview>>();

function isPreview(value: unknown): value is Preview {
  return isDynamicRecord(value) && typeof value.path === "string" && typeof value.mimeType === "string";
}

/** The preview of one image: a JPEG on disk, or the original when it is small or not an image we read. */
function previewOf(id: string, path: string, mimeType: string): Promise<Preview> {
  const type = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!PREVIEW_TYPES.has(type)) return Promise.resolve({ path, mimeType });
  const pending = making.get(id);
  if (pending) return pending;
  const run = (async (): Promise<Preview> => {
    const dir = previewDir();
    const meta = join(dir, `${safe(id)}.json`);
    try {
      const known = JSON.parse(await readFile(meta, "utf8")) satisfies unknown;
      if (isPreview(known)) {
        await stat(known.path);
        return known;
      }
    } catch {
      // Made below.
    }
    const image = nativeImage.createFromPath(path);
    if (image.isEmpty()) return { path, mimeType };
    const { width, height } = image.getSize();
    let made: Preview;
    if ((await stat(path)).size < PREVIEW_MIN_BYTES && Math.max(width, height) <= PREVIEW_EDGE) {
      made = { path, mimeType, width, height };
    } else {
      const scale = Math.min(1, PREVIEW_EDGE / Math.max(width, height));
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      const jpeg = (scale < 1 ? image.resize({ width: w, height: h, quality: "good" }) : image).toJPEG(PREVIEW_QUALITY);
      await mkdir(dir, { recursive: true });
      const target = join(dir, `${safe(id)}.jpg`);
      await writeFile(`${target}.tmp`, jpeg);
      await rename(`${target}.tmp`, target);
      made = { path: target, mimeType: "image/jpeg", width, height };
    }
    await mkdir(dir, { recursive: true });
    await writeFile(meta, JSON.stringify(made));
    return made;
  })().finally(() => making.delete(id));
  making.set(id, run);
  return run;
}

/** The signed links of one attachment, or null when this host has no public address or no such file. */
export async function publicMediaLink(mailbox: Mailbox, id: string): Promise<PublicMediaLink | null> {
  const root = base();
  if (!root || !port() || !started) return null;
  const attachment = await runCauseEffect(mailbox.resolveAttachment(id));
  if (!attachment) return null;
  const key = await secret();
  const exp = (Math.floor(Date.now() / 1000 / DAY) + 2) * DAY;
  const link = (variant: Variant) =>
    `${root}/${encodeURIComponent(id)}?v=${variant}&exp=${exp}&sig=${signature(key, id, variant, exp)}`;
  const preview: Preview = await previewOf(id, attachment.path, attachment.mimeType).catch(
    (error: unknown): Preview => {
      logger.warn("An image preview could not be made.", { cause: toLogValue(error) });
      return { path: attachment.path, mimeType: attachment.mimeType };
    },
  );
  return {
    url: link("original"),
    previewUrl: link("preview"),
    previewMimeType: preview.mimeType,
    mimeType: attachment.mimeType,
    ...(preview.width && preview.height ? { width: preview.width, height: preview.height } : {}),
    expiresAt: exp * 1000,
  };
}

function fail(response: ServerResponse, status: number): void {
  response.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
  response.end(status === 404 ? "Not found" : "Refused");
}

async function handle(mailbox: Mailbox, request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") return fail(response, 405);
  const url = new URL(request.url ?? "/", "http://media.invalid");
  const match = /^\/media\/([^/]+)$/u.exec(url.pathname);
  const variant = url.searchParams.get("v");
  const exp = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") ?? "";
  if (!match?.[1] || (variant !== "preview" && variant !== "original") || !Number.isInteger(exp))
    return fail(response, 404);
  const id = decodeURIComponent(match[1]);
  if (exp * 1000 < Date.now()) return fail(response, 403);
  const expected = Buffer.from(signature(await secret(), id, variant, exp));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return fail(response, 403);
  const attachment = await runCauseEffect(mailbox.resolveAttachment(id));
  if (!attachment) return fail(response, 404);
  const file =
    variant === "preview"
      ? await previewOf(id, attachment.path, attachment.mimeType)
      : { path: attachment.path, mimeType: attachment.mimeType };
  const size = (await stat(file.path)).size;
  const headers: Record<string, string> = {
    "Content-Type": file.mimeType || "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=86400",
    "Content-Disposition": "inline",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
  };
  let start = 0;
  let end = size - 1;
  const range = /^bytes=(\d*)-(\d*)$/u.exec(request.headers.range ?? "");
  let status = 200;
  if (range && size > 0) {
    if (range[1] === "" && range[2] !== "") {
      start = Math.max(0, size - Number(range[2]));
    } else {
      start = Number(range[1]);
      if (range[2] !== "") end = Math.min(end, Number(range[2]));
    }
    if (start > end || start >= size) {
      response.writeHead(416, { "Content-Range": `bytes */${size}` });
      response.end();
      return;
    }
    status = 206;
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  }
  headers["Content-Length"] = String(size === 0 ? 0 : end - start + 1);
  response.writeHead(status, headers);
  if (request.method === "HEAD" || size === 0) {
    response.end();
    return;
  }
  const stream = createReadStream(file.path, { start, end });
  stream.on("error", () => response.destroy());
  response.on("close", () => stream.destroy());
  stream.pipe(response);
}

let started = false;

/** Opens the media listener when this host has a public address. Safe to call more than once. */
export function startPublicMedia(mailbox: Mailbox): void {
  const listen = port();
  if (started || !base() || !listen) return;
  started = true;
  const server = createServer((request, response) => {
    handle(mailbox, request, response).catch((error: unknown) => {
      logger.warn("A media request failed.", { cause: toLogValue(error) });
      if (!response.headersSent) fail(response, 404);
      else response.destroy();
    });
  });
  server.on("error", (error) => {
    started = false;
    logger.warn("The media listener could not start.", { cause: toLogValue(error) });
  });
  server.listen(listen, "0.0.0.0", () => logger.info("Chat media is served over HTTPS.", { port: listen }));
}
