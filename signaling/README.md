# Signaling service

This FastAPI service matches two peers and forwards WebRTC setup messages. `POST /rooms` creates separate host and guest capabilities that expire after 24 hours; each WebSocket join must present its role's capability. The service allows one connected peer of each role, routes offer/answer/ICE messages, and serves room-memory MCP at `/mcp`. The local prototype keeps capabilities in process memory, so restarting it invalidates rooms. Limits cap active rooms, connection attempts, WebSocket message size, and per-peer signaling rate. Uvicorn access logs are disabled because invite capabilities are carried in the WebSocket query string.

## Run locally

```sh
cd signaling
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
uvicorn main:app --reload --host 127.0.0.1 --port 8765 --no-access-log
```

Room memory works without external credentials using a local SQLite database and FTS5 full-text search. It allows up to 60 memory operations per room per minute, retains up to 1,000 notes per room and 10,000 notes total, and prunes notes older than 180 days. To add Supermemory's hosted semantic search, create a Supermemory Free API key and export it before starting the service:

```sh
export SUPERMEMORY_API_KEY="your-free-account-api-key"
```

Use a dedicated Free account, do not add top-up credits, and do not enable pay-as-you-go billing. The service checks the account plan and free balance before each request and skips hosted calls if it detects a non-Free plan or low balance. Every note is retained locally regardless. Keep the key only on the signaling server.

When deployed on Render, the service automatically allows the platform-assigned `RENDER_EXTERNAL_HOSTNAME` for HTTP, WebSocket, and MCP host validation. For other public HTTPS reverse proxies or custom domains, allowlist the hostname carried in the HTTP `Host` header:

```sh
export MCP_ALLOWED_HOSTS="signal.example.com,signal.example.com:*"
```

Keep the SDK's default localhost host validation for local development. The MCP server provides `search_room_memory` and `save_room_memory`; both require an active room UUID and refuse access after the room disconnects. Treat invite URLs as secrets: they contain the guest capability.

The health endpoint is `http://127.0.0.1:8765/health`; memory availability is reported at `/memory/status`. The extension creates rooms with `POST /rooms` and joins `/ws/{roomId}` with `peer_id`, `role`, and `token` query parameters. Clients reconnect with bounded backoff; a lightweight heartbeat keeps a quiet session active. MCP clients connect to `http://127.0.0.1:8765/mcp` locally or `https://signal.example.com/mcp` when deployed. SQLite data lives at `signaling/data/room-memory.sqlite3`; set `ROOM_MEMORY_DB` to move it to persistent storage.

## Message format

Clients send JSON with a `type` and `payload`, for example:

```json
{"type":"signal.offer","payload":{"sdp":"..."}}
```

The service forwards the message with `roomId` and a server-assigned `from` peer ID. It does not relay file contents or other collaboration traffic.

Room membership and signaling are in-memory: rooms disappear when empty or when the process restarts, and one process handles all peers. Local memory persists in SQLite on disk, scoped by room UUID. A multi-instance deployment will need shared room routing and shared memory storage, plus authentication and TLS. The extension uses this service for signaling; workspace file updates travel directly over the WebRTC data channel.
