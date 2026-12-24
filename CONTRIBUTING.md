# Contributing

Open a focused pull request with a description, verification steps and any protocol changes. Use synthetic data for examples and tests. Keep live invitations, source snapshots, API credentials, generated files and VSIX builds out of Git. See [SECURITY.md](SECURITY.md) for private reports.

## Build and test

Use Git, Node 22.23.4 with npm, Python 3.10 or newer and desktop VS Code 1.106 or newer.

```sh
npm ci --ignore-scripts
npm test
npm run worker:dry-run
npm run test:integration
npm run package
```

- `npm test` compiles TypeScript, generates Wrangler types and tests the board, checkpoints, chat, document extraction, managed batches, join recovery, paths and permissions. It does not invoke a live agent.
- Integration tests use installed Chrome, port 8876, a temporary local Worker and test folders. On Linux set `GROUP_TEST_CHROME` to the absolute Chrome executable. The tests exercise real WebRTC, synthetic agents, 15 clients in one room and 120 authenticated sockets across eight rooms. Run them on macOS or Linux.
- After compilation, `GROUP_TEST_PERF=1 npm run test:integration` measures three six-file batches with session permission and 40 ms added per coordinator request. It times the broker through confirmation, then checks all three clients and outstanding locks. Model generation is excluded.
- On macOS use `node checks/isolation.cjs`, `node checks/commands.cjs` and `node checks/nativeCodex.cjs` for the sandbox and CLI adapters. `npm run project:demo -- --smoke` activates two disposable VS Code profiles. The legacy end-to-end scripts can call signed-in providers and are outside CI.
- With Codex CLI installed on macOS, run `node checks/codexRoom.cjs` after compilation. It uses a local model fixture and the real CLI and room broker to check approved and declined edits in an empty workspace. It needs no account or API credits.
- Press F5 to launch a development host. Run `npm run worker:dev` and set the development host's `agentCollab.signalingUrl` to `ws://127.0.0.1:8787` for local group rooms.

## Design invariants

Preserve the owner and request identity of each file grant. A managed writer must acquire, read, stage and release. The group coordinator checks the current base and fencing token and requires a replica receipt before it changes a file version. A stale client must retry with the new content. Do not allow a failed sandbox to fall back to unrestricted execution.

Test changes on clean, conflicting, disconnected and reconnected workspaces. For changes to a message format, describe extension and coordinator compatibility. All additions should include tests and follow the existing project license.
