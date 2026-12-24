# Cloudflare signaling Worker

This Worker manages room creation, project metadata and WebRTC signaling. Each room maps to one SQLite-backed Durable Object. Room capabilities expire after 24 hours; only hashes are stored. Room memory is removed when the room expires. Group rooms support up to 15 enrolled members. The original host/guest endpoints still support pair rooms. File bytes travel directly between peers over WebRTC.

## Local development

Wrangler is a root development dependency. From the repository root run `npm run worker:dev` for local development, `npm run worker:typecheck` for static checks, and `npm run worker:types` to generate Cloudflare runtime types. `npm run worker:deploy` publishes the Worker. The hosted service is `https://agent-collab-signaling.agent-collab-vscode.workers.dev`; its health endpoints have responded over HTTPS. The local FastAPI server at `../signaling` supports the legacy pair-room protocol.

## Routes

- `GET /health` returns status, protocol and a projects capability flag.
- `POST /rooms?mode=group` creates a group room and returns its owner capability and reusable invite. The legacy request without a mode creates a pair room.
- `POST /rooms/{roomId}/members?token=...` exchanges the group invite for an individual membership credential.
- `GET /ws/{roomId}?mode=group&peer_id=...&token=...` connects a member to room presence, targeted WebRTC signaling, chat, and file version notifications.
- `POST /rooms/{roomId}/workspace?token=...` handles manifests, member administration, replica receipts, and fenced file commits.
- `GET /ws/{roomId}?peer_id=...&role=host|guest&token=...` upgrades to the authenticated signaling socket.
- `POST /mcp?room_id=...&token=...` exposes authenticated `search_room_memory` and `save_room_memory` tools backed by room-local SQLite, capped at 1,000 notes and 60 operations per minute.
- `POST /rooms/{roomId}/locks?token=...` supports `acquire`, `poll`, `renew`, `release`, `cancel`, and `list`. Leases expire after 30 seconds and each grant increments a fencing token.

Room creation is limited to five requests per IP per 10 minutes and 1,000 per hour globally. Run `node checks/groupRoom.cjs` against a local Wrangler server on port 8876 to exercise WebRTC, membership, room isolation, locks, and reconnects.

The owner can revoke a group member and rotate the invite. A large public rollout still needs quota monitoring and wider network testing.

## Project board

The project protocol adds a room-local project_board table, created on first use. The authenticated workspace route accepts board, task and proposal actions. Task transitions check the authenticated member, role and expected task revision. Review publication additionally checks the task revision and the proposed path, base and target hash on each commit. WebSocket group.board events invalidate the board and group.locks carries display-only lock summaries. Existing room invitations, pair endpoints and lease operations remain supported.

Seed may include checkpoint metadata and memory notes for a fresh room. The Worker never fetches Git or stores Git credentials, project file contents or draft bytes. The board expires with its room. Checkpoints live in the repository explicitly selected by the user.

Run `npm run check:project` for static and offline tests. With local Wrangler on port 8876, run `GROUP_TEST_PROJECT=1 node checks/groupRoom.cjs`, `GROUP_TEST_ALL_BROWSER=1 node checks/groupRoom.cjs`, and `node checks/groupCapacity.cjs` sequentially. On macOS `sh scripts/test-host.sh` verifies extension activation and recovery in a separate VS Code profile. `node checks/preview.cjs` runs a local npm test server. Avoid editing watched source or package configuration during socket tests as Wrangler reloads the process.
