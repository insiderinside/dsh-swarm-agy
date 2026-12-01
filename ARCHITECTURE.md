# Architecture — dsh-swarm-agy

## 1. High-Level Overview

`dsh-swarm-agy` is a DeepSeek Harness (DSH) web plugin that exposes a live multi-agent Swarm Board in the DSH right sidebar. It consists of four layers:

```
┌────────────────────────────────────────────────────────────────────┐
│ DSH Web UI (Host)                                                  │
│  └─ lib/client.js (sidebarRightTabs: "Swarm Agy")                  │
│      ├─ Polls GET /swarm-agy/api/swarms (paused when tab hidden)   │
│      ├─ Syncs host CSS vars / theme (<style> MutationObserver)     │
│      └─ Renders <iframe src="/swarm-agy/?conversationId=...">      │
└───────────────────────────────┬────────────────────────────────────┘
                                │ HTTP (loopback / trustedHosts)
┌───────────────────────────────▼────────────────────────────────────┐
│ DSH Host Plugin (lib/index.js)                                     │
│  ├─ Serves static board/* assets with mtime:size memory cache      │
│  └─ Routes /swarm-agy/api/{swarms,swarm,member,frame}              │
└───────────────────────────────┬────────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────────┐
│ Backend & Storage (board/backend.mjs + bin/swarm-cli.mjs)          │
│  ├─ Primary:  ~/.dsh/brain/swarm/<swarmId>/                        │
│  └─ Fallback: ~/.gemini/*/brain/*/.system_generated/swarm/         │
└────────────────────────────────────────────────────────────────────┘
```

## 2. Module Responsibilities

| Component | Path | Responsibility |
| --- | --- | --- |
| Host Plugin | `lib/index.js` | Registers `/swarm-agy` prefix on `ctx.webServer`, enforces `isTrustedRequest()`, caches static assets, dispatches `/api/*` endpoints. |
| Client Plugin | `lib/client.js` | Registers the right-sidebar tab (`dsh-swarm-agy`), manages swarm selector, pauses polling on `document.hidden`, syncs host theme & `dsh-wallpaper-engine` `<style>` changes via `postMessage`. |
| Backend Engine | `board/backend.mjs` | Discovers swarms, parses `members.json` / `board.jsonl` / `transcript.jsonl` / `view.json`, computes early ETag, serves member details and frame images. |
| Channel & Mention Parser | `board/channels.mjs` | Extracts `@mention` tokens in $O(M + N)$ with word-boundary and copy-prefix (`<name>-<digits>`) matching. |
| Board Frontend | `board/app.js`, `board/hive.js`, `board/styles.css`, `board/index.html` | Renders Overview, Board, Members (+ `#member-drawer`), Graph/Hive replay, and Raw tabs; batches DOM clamp measurements; pauses polling when hidden. |
| Host Bridge | `board/preload.js` | Bridges `window.sidecar.fetch` to `/swarm-agy/api/*`, applies host theme tokens to `:root`, and guards `message` events with `ev.source === window.parent`. |
| Swarm CLI | `bin/swarm-cli.mjs` | File-locked (`openSync(..., 'wx')`) + atomic-write CLI for DSH agents to initialize swarms, add members, post messages, kill members, and read state. |

## 3. Data Storage & Discovery

Each swarm directory contains:

- `members.json` — Swarm title/goal and member map (`role`, `model`, `color`, `status`, `wakeMode`, `conversation_id`, `updated_at`).
- `board.jsonl` — Append-only newline-delimited JSON messages (`seq`, `agent`, `text`, `time`, `ts`).
- `view.json` / `view.html` *(optional)* — Coordinator narrator state rendered in the Overview tab.
- `transcript.jsonl` *(optional)* — Agent execution steps summarized for member activity and `#member-drawer` **Transcript** tab.

`brainRoot(appData)` resolves `~/.dsh/brain/swarm` directly for DSH swarms (`isDshSwarmRoot(appData)`) and `join(appData, 'brain')` for Antigravity (`agy`) directories.

## 4. HTTP API Contract

- `GET /swarm-agy/` — Serves `board/index.html`.
- `GET /swarm-agy/api/swarms` — Returns `{ ok: true, swarms }` (cached up to `ROSTER_SCAN_TTL_MS`).
- `GET /swarm-agy/api/swarm?conversationId=...&etag=...` — Returns snapshot or `{ unchanged: true, etag }` via `computeLocalEtag()` without parsing `board.jsonl`.
- `GET /swarm-agy/api/member?conversationId=...&member=...` — Returns `{ ok, swarm, member, messages, mentions, transcript }`.
- `GET /swarm-agy/api/frame?conversationId=...&path=...` — Serves allowed screenshot frames (`<= 8 MB`, path-confined to `allowedFilesOf()`).

## 5. Performance & Caching

- **Backend**: Early-ETag (`computeLocalEtag()`), bounded LRU caches (`fileCache`, `titleCache`, `viewJsonCache`, `transcriptCache`), 256 KB tail-read + single-pass parse in `summarizeTranscript()`, and `staticCache` keyed by `mtimeMs:size`.
- **Frontend**: Tab-gated rendering (`renderGraph()` / `renderRaw()` skipped when inactive), `mdForMessage()` render cache, `Map` indices (`msgBySeq`, `memberByName`), two-pass `measureClamps()` to avoid layout thrashing, sprite canvas caching in `hive.js`, and `document.hidden` polling pause.

## 6. Testing Strategy

- `test/backend.test.mjs` — Tests `brainRoot`, `readView`, `allowedFilesOf`, `localConversation`, `getSwarmData` early-ETag, `getMemberDetail`, `mentionsOf`, `isTrustedRequest` (including IPv6 `[::1]:port`), and `bin/swarm-cli.mjs` (path traversal rejection, concurrent `post` locking) inside an isolated `DSH_SWARM_ROOT` temp directory.
- `test/frontend.test.mjs` — Runs `board/preload.js` and `board/app.js` in an isolated Node `vm` with mock DOM/canvas to verify `ev.source` guard, `syncScheme()` transparent-background handling, `openMemberDrawer()`, `resetSwarm()`, `goToPost()`, and `keydown` drawer guards.
