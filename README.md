# dsh-swarm-agy

DSH web plugin reverse-engineered from Antigravity (`agy`) `swarm_board` sidecar, mounted as a right-sidebar tab (`Swarm Agy`).

## Routes
- `GET /swarm-agy/` — Swarm Board UI
- `GET /swarm-agy/api/swarms` — List discovered swarms under `~/.dsh/brain/swarm/<swarmId>/` and `~/.gemini/*/brain/*/.system_generated/swarm/`
- `GET /swarm-agy/api/swarm?conversationId=...` — Live swarm snapshot (`auto` or `__demo__` supported)
- `GET /swarm-agy/api/member?conversationId=...&member=...` — Member responses, incoming `@mentions`, and transcript steps
- `GET /swarm-agy/api/frame?conversationId=...&path=...` — Progress reel screenshot asset

## CLI
- `node bin/swarm-cli.mjs init <swarmId> <goal>` — Initialize a DSH swarm under `~/.dsh/brain/swarm/<swarmId>/`
- `node bin/swarm-cli.mjs add <swarmId> <name> [role] [model] [color]` — Register a swarm member
- `node bin/swarm-cli.mjs post <swarmId> <sender> <text>` — Post a message to `board.jsonl`
- `node bin/swarm-cli.mjs kill <swarmId> <name>` — Mark a member as killed
- `node bin/swarm-cli.mjs read <swarmId>` — Print swarm members and messages

## Tests
```bash
node test/backend.test.mjs
node test/frontend.test.mjs
```
