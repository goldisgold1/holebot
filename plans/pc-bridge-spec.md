# PC Bridge: VPS agents use your PC (computer use + files)

Status: spec, not built. Owner: Vincent. Written 2026-11-05.

## 1. Goal

An agent running on the VPS (COS, Rosie, Producer, …) can, when you allow it:

1. **See and control your PC**: screenshot, click, type, scroll, open apps. This is what Claude desktop and ChatGPT do.
2. **Move files with your PC**: put a file into a folder on your PC, and read a file from a folder you allowed. Today it can only attach a file to a chat reply.

Everything runs through the HoleBot desktop app you already have open and signed in. The VPS never connects into your PC.

## 2. How Claude and ChatGPT do it (the model we copy)

| Piece | Claude / ChatGPT | HoleBot today | PC Bridge |
|---|---|---|---|
| Where the model runs | Cloud | VPS | VPS (no change) |
| Local app with an outgoing connection | Claude desktop / Chrome extension / ChatGPT app | HoleBot desktop, already connected to the VPS | Same connection, new capability |
| Who runs the tool | The local app runs it and returns the result | Only the machine running the agent (the VPS's virtual screen) | Your HoleBot desktop runs it for the VPS agent |
| Permission | Per app or site the first time, visible "Claude is using…" state, stop button | Per-agent `computerUse` toggle + consent cards (local agents only) | Per-agent "Can use my PC" toggle, per-app OK on your PC, overlay, stop |
| Files | Upload to cloud storage, links back down | You attach to chat (100 MB) / agent attaches to reply | Agent push into a chosen folder, approved pull from allowlisted folders |

The key idea: **the tools run on your PC, the brain stays on the VPS.** Your PC only answers requests on a connection it opened.

## 3. What exists (reuse)

- **Desktop ↔ VPS connection.** It's signed in and carries the Team API (`src/main/remote-server-manager.ts`, team protocol in `packages/contracts/src/team-protocol/`), plus session events pushed to the client. New features are added as optional `*-v1` capabilities that the host advertises (see `docs/architecture/servers.md`).
- **Computer-use driver on the PC.** `cua-driver` is started by `src/main/cua-driver-runtime.ts` (daemon on a named pipe) and given to local agents as an MCP server (`CuaDriverRuntime.mcpServerConfig()` → `AgentService.enabledMcpServers()`).
  - It brings the cursor overlay and action tap (`cua-driver-action-tap.ts`, `computer-use-highlight-window.ts`).
  - It brings the setup UI (`src/renderer/src/features/computer-use/`).
- **File transfer pieces.**
  - Upload is `RemoteServerManager.uploadAttachment`.
  - Download covers `attach_files_to_response`, `downloadSharedFile` and `downloadWorkspaceFile`.
  - Limits: 100 MB per file, 250 MB per set (`packages/contracts/src/input-limits.ts`, `team-protocol/v2.ts`).
- **Approval cards.** The consent cards local agents already get for tool calls, with "Always allow".
- **Pattern to copy.** `browser-sign-in-v1` already does "something happens on the member's own PC and only the result goes to the server".

## 4. What's missing

- **Server → desktop tool calls.** Nothing lets the host ask a connected desktop to run a tool and wait for the answer. `src/backend/agent/developer-instructions.ts:332` tells agents they cannot reach your device.
- **Agent-started file moves to or from the PC.**

## 5. Design

### 5.1 New capability: `device-tools-v1`

**Desktop → host (register).** After sign-in, the desktop sends `POST /v1/devices/register` with:

- `{ deviceId, name: "Vincent's PC", platform, tools: [...], allowedAgents: [...] }`
- `tools` is the list of `cua-driver` MCP tools plus the file tools below, with their JSON schemas.
- `allowedAgents` is what you ticked on this PC. The PC decides; the server cannot widen it.
- It re-registers on reconnect, and on any change to the tools or allowed agents.

**Host → desktop (call).** The host pushes a `device.call` event on the existing session event stream:

- `{ callId, deviceId, agentId, tool, args, deadline }`

**Desktop → host (result).** The desktop answers with `POST /v1/devices/result`:

- `{ callId, ok, result | error }`
- Screenshots go up as attachments through the existing upload route, and the result carries the attachment id. That keeps the 100 MB limits and storage in one place.

**Host side.**

- A per-agent MCP server `my_pc` exists only while a registered device lists that agent.
- Its tools forward to the device and wait. The timeout is 60 s for actions, 10 min for a file pull.
- If the device is offline, the tool answers "Your PC is offline (HoleBot desktop closed)". It never hangs.
- `developer-instructions.ts` gets a line, shown only when a device is attached: "You can use Vincent's PC through the `my_pc` tools; prefer the server for everything else."

**Old clients.** A desktop or host without `device-tools-v1` shows nothing, just like the other `*-v1` capabilities.

### 5.2 Computer use on the PC

- **Execution.** The desktop forwards `device.call` for computer-use tools to its local `cua-driver` daemon. It's the same daemon local agents use, so there's no new driver.
- **Overlay.** While a remote agent drives, the existing cursor overlay shows "COS is using your PC" with a **Stop** button. Stop cancels all pending calls for that agent and turns off its permission until you turn it back on.
- **Per-app permission.** The first time a remote agent touches an app, a card on your PC asks "Allow COS to use Chrome? Once / Always / No". This reuses the existing app-access approval flow, with answers stored per agent on the PC.
- **Never allowed**, a hard block on the PC that the server can't change:
  - Password managers.
  - Banking and crypto apps.
  - Windows Settings and security dialogs (UAC, Windows Security).
  - The HoleBot sign-in screen.
- **One driver at a time.** While you move the mouse or type, agent actions pause for 3 s. Two agents can't drive at once; the second one waits in a queue.

### 5.3 Files

These are tools on the same channel, run by the desktop, never raw paths from the server:

| Tool | What it does | Guard |
|---|---|---|
| `pc_put_file(name, attachmentId, folder?)` | Saves a server file to your PC | Only into the **drop folder** (default `Downloads\HoleBot`) or its subfolders; never overwrites (adds ` (2)`) |
| `pc_list(folder)` | Lists files | Only allowlisted folders |
| `pc_get_file(path)` | Uploads a file from your PC to the agent | Allowlisted folders only; card "COS wants `report.xlsx` (2.1 MB). Send?" unless that folder is set to "auto-send" |
| `pc_open(path)` | Opens a file in its default app | Drop folder only |

Details:

- **Allowlist.** Set in HoleBot desktop → Settings → My PC, for example `Desktop`, `Downloads\HoleBot`, `Documents\Reels`. The default is the drop folder only.
- **Size.** Same limits as chat: 100 MB per file, 250 MB per batch. Files over the limit get a clear error.
- **Logging.** Every transfer goes in a "My PC activity" log on the PC: who, what, when.

### 5.3b Heavy files (GBs: raw Reels, 4K masters, zips)

Today's chat path holds a whole file in one request, capped at 100 MB per file. For heavy files we add a separate lane, `big-files-v1`, and leave the chat attachments as they are.

**Upload (PC → VPS)**

- **Chunks.** The file is cut into 8 MB pieces. Each piece is checked (SHA-256) and sent on its own, 4 at a time.
- **Resume.** If Wi-Fi drops or the PC sleeps, it picks up from the last finished piece instead of starting over.
- **Destination.** Pieces are written straight to the VPS disk (`/data/files/<agent>/…`), never held in memory. The host joins them and checks the whole-file hash.
- **Cap.** Raised to 20 GB per file, configurable. The real limit is the VPS disk space: the host refuses up front when free space is under file size + 10 GB.
- **UI.** A drag-and-drop transfer tray with a progress bar, speed, pause/resume and cancel. Transfers keep going while you chat.

**Download / viewing (VPS → PC)**

- **Stream, don't download first.** The host serves files with HTTP range requests, so a 3 GB video starts playing at once and seeking jumps without loading everything.
- **Previews.** On upload, the host makes a light preview (a 720p proxy for video, thumbnails for images and PDFs). Chat shows the preview; "Open original" streams the full file.
- **Big downloads.** These use the same chunked and resumable path, in reverse, into the drop folder.

**Agents**

- Agents get a file id and path on the VPS, not the bytes in their context.
- They work on the file with their own tools (ffmpeg, Python) on the server, then hand back a new file id.

**Compared with ChatGPT and Claude**

- Their chat uploads are capped at roughly 512 MB (ChatGPT) and about 30 MB per file (Claude chat).
- This lane is resumable and GB-sized because it is your own server and disk.

### 5.4 Settings UI

- **HoleBot desktop**, Settings → **My PC** (new tab):
  - Master switch "Let server agents use this PC" (default off).
  - Per-agent ticks, split into Computer use and Files.
  - The drop folder and the allowlist.
  - Remembered app permissions, with Forget.
  - The activity log.
- **Agent settings panel** (any device): a read-only line "Can use Vincent's PC: computer use ✓, files ✓", set from the PC.
- **Phone**: shows the same read-only line. It can turn a permission **off** but never on.

## 6. Safety rules (non-negotiable)

1. Off by default. Only turned on from the PC itself, by a person, not by an agent or the server.
2. Only works while HoleBot desktop is open, signed in, and the screen is unlocked. A locked screen means "PC unavailable".
3. The PC enforces every limit (agents, apps, folders); the server only asks.
4. Visible always: overlay + tray icon state while any remote call runs; Stop is one click.
5. No credentials: agents never type passwords, card numbers or codes on the PC. The tool refuses when the focused field is a password field.
6. Everything is logged on the PC (activity log) and on the server (agent tool history).

## 7. Build order

1. **Contracts.** `device-tools-v1` types in `packages/contracts/src/team-protocol/device-tools-v1.ts`, plus the host advertisement.
2. **Host.**
   - Device registry.
   - The `device.call` event.
   - The result route.
   - The per-agent `my_pc` MCP forwarder, with timeouts and offline errors.
   - The developer-instruction line.
3. **Desktop main.**
   - Register on connect.
   - Run calls through `cua-driver` and the file tools.
   - Upload results and screenshots through the existing attachment route.
   - Overlay and Stop.
   - Hard blocks.
4. **Desktop UI.** The My PC settings tab, the per-app and file cards, the activity log.
5. **Files first, computer use second.** File push and pull are smaller and safer, so ship them before computer use.
6. **Tests.**
   - Contract tests.
   - Host forwarder: timeout, offline, revoked mid-call.
   - Desktop path guard: no `..`, no symlinks out of allowlisted folders.
   - An end-to-end run on the VPS with COS against this PC.
7. **Ship.**
   - Server: `holeai-internal` → `ship.sh` → agents container.
   - Desktop build on the PC.
   - Mobile shows the read-only line later.

## 8. Rough size

- Contracts + host: ~2–3 days.
- Desktop main + UI: ~3–4 days.
- Tests + live check: ~1–2 days.

Files only (steps 1–4 without computer use) is about half of that.

## 9. Open questions for Vincent

1. **Which agents get PC access first?** Suggested: COS and Producer, files only.
2. **Drop folder.** Is `Downloads\HoleBot` OK?
3. **Elle's PC.** Should it be able to join later as a second device? The design supports several devices: `my_pc` becomes `pc:<name>`.
4. **Locked screen.** "PC unavailable" (safer), or allow file transfers while locked?

## 10. Notes

- When testing, launch HoleBot desktop **through Explorer**, not from a Claude shell. Claude's shells redirect AppData into Claude's package folder, which splits the profile (see the 2026-11-05 sign-in bug).
- This does not touch any hole.fm pinned files.
