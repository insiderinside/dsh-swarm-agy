# CLAUDE.md

Instructions for AI assistants working in `dsh-swarm-agy`. Read `AGENTS.md` and `ARCHITECTURE.md` for full context.

## Quick Commands

```bash
# Syntax check
node --check lib/index.js lib/client.js board/backend.mjs board/channels.mjs board/app.js board/hive.js board/preload.js bin/swarm-cli.mjs

# Run isolated test suites
node test/backend.test.mjs
node test/frontend.test.mjs

# CLI usage (writes to ~/.dsh/brain/swarm/<swarmId>/ unless DSH_SWARM_ROOT is set)
node bin/swarm-cli.mjs init <swarmId> "<goal>"
node bin/swarm-cli.mjs add <swarmId> <name> [role] [model] [color]
node bin/swarm-cli.mjs post <swarmId> <sender> "<text>"
node bin/swarm-cli.mjs kill <swarmId> <name>
node bin/swarm-cli.mjs read <swarmId>
```

## Key Conventions

- Pure ESM + Node.js stdlib only; no build step and no external dependencies.
- Keep `brainRoot(appData)` consistent across all path helpers in `board/backend.mjs` so both `DSH_SWARM_ROOT` (`~/.dsh/brain/swarm`) and `~/.gemini/<app>/brain` work seamlessly.
- In `board/app.js`, keep `syncScheme()` alpha-aware (ignore luminance calculation when `--background` has `alpha === 0`) so transparent themes from `dsh-wallpaper-engine` preserve the host's `data-theme`.
- Always run both `test/backend.test.mjs` and `test/frontend.test.mjs` after any change.
