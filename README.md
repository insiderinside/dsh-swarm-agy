# dsh-swarm-agy

![Node >=20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![Platform](https://img.shields.io/badge/platform-DeepSeek%20Harness-1f6feb)
![Module](https://img.shields.io/badge/module-ESM-f7df1e)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

[English](README.md) | [中文说明](README.zh-CN.md)

A DeepSeek Harness (DSH) web plugin reverse-engineered from the Antigravity (`agy`) `swarm_board` sidecar and mounted as a right-sidebar tab (**Swarm Agy**) inside the DSH Web UI.

## Overview

`dsh-swarm-agy` serves the Swarm Board UI under `/swarm-agy/` via the DSH `webServer` and renders it inside the right sidebar panel. It reads live multi-agent swarm activity (`members.json`, `board.jsonl`, `view.json`, and `transcript.jsonl`) from DSH-managed swarms as well as Antigravity (`agy`) swarms, and provides a CLI (`bin/swarm-cli.mjs`) for DSH agents to record live collaboration.

## Key Features

- **Overview**: Displays the built-in summary by default and the narrator view (`view.json` / `view.html`) when available; set `SWARM_OVERVIEW=false` to disable the built-in summary.
- **Board**: Real-time `board.jsonl` message feed with search, agent filter, channel filter, and `@mention` chips.
- **Members & Member Drawer**: Live member roster from `members.json` showing status (`Active`, `Waiting`, `Killed`), model, last transcript activity, and unread counts. Member cards open `#member-drawer` (**Responses**, **Mentions**, **Transcript**); explicit Open actions navigate to known DSH sessions, otherwise fall back to the drawer. Remote members show their host instead of navigating locally.
- **Graph & Replay**: Interactive `@mention` relationship graph with timeline replay controls (on by default; set `SWARM_GRAPH_TAB=false` to hide).
- **Raw Inspector**: Direct inspection of raw `members.json` and `board.jsonl` payloads (on by default; set `SWARM_RAW_TAB=false` to hide).
- **Swarm Picker**: Auto-detects active swarms or lets you switch between discovered swarms.
- **Floating Launcher**: A round swarm button (bottom-right) opens the board in a overlay panel, so it stays reachable where the DSH right sidebar is hidden — notably DS Bot mode (`surface=bot`), where ds-bot hides the dock entirely. Works on desktop and mobile.
- **Auto-open once per session**: On screens wider than 820px, the board opens by itself when a swarm still has active members and was updated in the last 30 minutes. Closing it keeps that swarm closed for the tab; a different newly active swarm can still appear. Mobile never auto-opens (it would cover the chat) — use the launcher.
- **Host Theme Sync**: Automatically adapts light/dark theme and CSS variables from the DSH host, including transparent backgrounds with `dsh-wallpaper-engine`.

The **Swarm Agy** page in DSH Settings exposes **Overview**, **Graph & Replay**, and **Raw Inspector** toggles. All three default to on; saving a toggle reloads the plugin. The corresponding environment variables remain defaults for standalone backend use; DSH Settings takes precedence in the installed plugin. The Overview's pixel-bee flight graph draws all live team members and actual directed `@mention` edges; it does not invent placeholder workers or links.

## Requirements

- **Node.js**: `>= 20`
- **DeepSeek Harness (DSH)**: Web runtime with `webServer`, `@deepseek-ai/dsh-client-runtime`, `@deepseek-ai/dsh-client-ui-slots`, and `@deepseek-ai/dsh-client-ui-sidebar-right`

## Installation & Setup

1. Clone this repository into your DSH plugins directory:
   ```bash
   git clone https://github.com/insiderinside/dsh-swarm-agy.git ~/dsh-plugins/dsh-swarm-agy
   ```
2. Include `~/dsh-plugins/dsh-swarm-agy` in your DSH profile (e.g., `webplugins`) and enable the `include:swarm-agy` plugin entry via `plugin_manager` or your profile configuration.
3. Refresh the DSH Web UI and open the **Swarm Agy** tab in the right sidebar, or click the **floating swarm button** at the bottom-right (required in DS Bot mode, where the right sidebar is hidden).

## Data Storage Locations

- **Primary (DSH Swarms)**: `~/.dsh/brain/swarm/<swarmId>/` (configurable via `DSH_SWARM_ROOT`)
- **Fallback (Antigravity `agy` Swarms)**: `~/.gemini/*/brain/*/.system_generated/swarm/`

## HTTP Routes

All routes are mounted under `/swarm-agy` and restricted to loopback/trusted hosts:

- `GET /swarm-agy/` — Swarm Board UI
- `GET /swarm-agy/api/swarms` — List discovered swarms
- `GET /swarm-agy/api/swarm?conversationId=...` — Live swarm snapshot (`auto` supported; supports `etag` early-exit)
- `GET /swarm-agy/api/member?conversationId=...&member=...` — Member responses, incoming `@mentions`, and transcript steps
- `GET /swarm-agy/api/frame?conversationId=...&path=...` — Progress reel frame asset

## CLI Usage

Use `bin/swarm-cli.mjs` to create and update DSH swarms safely (uses advisory file locking and atomic writes):

```bash
# Initialize a new swarm
node bin/swarm-cli.mjs init <swarmId> "<goal>"

# Register a member
node bin/swarm-cli.mjs add <swarmId> <name> [role] [model] [color]

# Post a message to board.jsonl
node bin/swarm-cli.mjs post <swarmId> <sender> "<text>"

# Mark a member as killed
node bin/swarm-cli.mjs kill <swarmId> <name>

# Read current members and messages
node bin/swarm-cli.mjs read <swarmId>
```

## Keyboard Shortcuts

- `Space` — Play/pause timeline replay in the **Graph** view (disabled while the member drawer is open)
- `ArrowLeft` / `ArrowRight` — Step backward/forward through the replay timeline

## Architecture Overview

- `lib/index.js` — DSH host plugin entry (`webServer` prefix `/swarm-agy`, trusted-host check, static cache, API routing)
- `lib/client.js` — DSH client UI plugin registering the right-sidebar tab, theme sync observer, and visibility-aware polling
- `board/backend.mjs` — Swarm discovery, `board.jsonl` / `members.json` / `transcript.jsonl` parsing, early-ETag checks, and member detail queries
- `board/channels.mjs` — `@mention` token extraction and channel resolution
- `board/app.js`, `board/hive.js`, `board/preload.js` — Frontend UI, graph/hive rendering, member drawer, and host bridge
- `bin/swarm-cli.mjs` — File-locked CLI for managing `~/.dsh/brain/swarm/<swarmId>/`

## Testing

Run the isolated backend, CLI, and frontend test suites:

```bash
node test/backend.test.mjs
node test/frontend.test.mjs
```

## License

Licensed under the [MIT License](LICENSE).
