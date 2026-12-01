# AGENTS.md

Guidelines for coding agents working in `dsh-swarm-agy`.

## Project Overview

`dsh-swarm-agy` is a zero-dependency Node.js ESM web plugin for DeepSeek Harness (DSH) that serves the Swarm Board UI at `/swarm-agy/` and mounts it as a right-sidebar tab (`Swarm Agy`).

## Stack & Constraints

- **Runtime**: Node.js `>= 20`, pure ESM (`"type": "module"`).
- **Zero runtime dependencies**: Do not add external npm packages; use Node.js stdlib and browser Web APIs only.
- **Data paths**:
  - Primary (DSH swarms): `~/.dsh/brain/swarm/<swarmId>/` (overridable via `DSH_SWARM_ROOT`).
  - Fallback (Antigravity `agy` swarms): `~/.gemini/*/brain/*/.system_generated/swarm/`.
- **Security**:
  - Keep `isTrustedRequest()` restricted to loopback (`127.0.0.1`, `localhost`, `::1`) and DSH `trustedHosts`.
  - Validate `swarmId` against `ID_RE = /^[a-z0-9][a-z0-9_-]{2,}$/i`.
  - Keep `ev.source === window.parent` validation in `board/preload.js`.

## Key Files

- `lib/index.js` — DSH host plugin (`webServer` prefix `/swarm-agy`, static cache, API routes).
- `lib/client.js` — DSH client UI plugin (right-sidebar tab, theme observer, visibility-aware polling).
- `board/backend.mjs` — Swarm discovery, `board.jsonl` / `members.json` / `transcript.jsonl` parsing, early-ETag, member detail.
- `board/channels.mjs` — `@mention` token extraction and channel resolution.
- `board/app.js` — Swarm Board UI, `#member-drawer`, graph, raw inspector, and theme sync.
- `board/hive.js` — Interactive `@mention` hive/graph canvas renderer.
- `board/preload.js` — Host bridge and CSS variable sync into iframe `:root`.
- `bin/swarm-cli.mjs` — File-locked CLI (`init`, `add`, `post`, `kill`, `read`).

## Verification Gate

Run all syntax checks and test suites before committing or reloading the plugin:

```bash
node --check lib/index.js lib/client.js board/backend.mjs board/channels.mjs board/app.js board/hive.js board/preload.js bin/swarm-cli.mjs
node test/backend.test.mjs
node test/frontend.test.mjs
```

- Always use isolated temp directories (`mkdtempSync` + `DSH_SWARM_ROOT`) when testing writes; never mutate `~/.dsh/brain/swarm/` during automated tests.
- When updating routes, CLI commands, or storage paths, update `README.md`, `README.zh-CN.md`, and `ARCHITECTURE.md` to match the code.
