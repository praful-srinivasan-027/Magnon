# Agent Collaboration

A VS Code extension for people running coding agents together on one project. Each collaborator works in a local folder and controls the agents on their computer. A room can have up to 15 members.

Use **Send** for a managed edit or **Plan** to split work between people. Watch progress in shared chat, compare drafts and approve changes before they reach the team. You can join and review work without installing an agent.

[Quick demo](DEMO.md) · [Development](CONTRIBUTING.md) · [Privacy](PRIVACY.md) · [Security](SECURITY.md) · [Changes](CHANGELOG.md) · [MIT license](LICENSE)

## Try it on one Mac

Install desktop VS Code 1.106+, Git and Node.js 22.23.4 with npm. From the repository root run

```sh
npm ci --ignore-scripts
npm run project:demo
```

This opens Alice and Bob in separate VS Code development profiles with a temporary Git repository and local coordinator. In Alice, use **Agent Collab → Host a room**. In Bob, choose **Join a room** and paste Alice's invite. Review the starting files and keep the session tabs open. Stop the local coordinator with Ctrl+C. The demo uses temporary folders. Save anything you want to keep elsewhere.

## Work on separate computers

1. Install the same VSIX on each machine using **Extensions → … → Install from VSIX**. Reload and open one trusted local folder. A new empty guest folder works well.
2. Use the matching Worker for group projects. The default hosted service is configured in the extension. To host your own, follow the [Worker guide](signaling-worker/README.md) and set `agentCollab.signalingUrl` to its `wss://` address. A coordinator with project support returns `"projects": true` from `GET /health`. Older coordinators support basic room operations only.
3. The host shares the invite privately. Group invite codes start with `AC3-` on the default service. Custom coordinators use full invite URLs. The room lasts 24 hours. A member keeps a seat while offline. Removing a member rotates the invite.
4. Review the host snapshot before sharing it. On joining, missing files arrive automatically. Conflicting files require approval and replacement creates local backups. Guest-only files stay private. Wait for **Room workspace ready**.
5. Open **Agent Collaboration → Room chat**. The model selector starts on **Automatic** and prefers an available Codex CLI. Select a provider or model for future prompts. The status bar opens room controls, including member management and disconnect.

## Choose how to work

| Action | Result |
| --- | --- |
| **Send** | Start a managed task. Approve individual edits or allow local managed edits for this session. Deletions always need approval. |
| **Plan** | Enter one task or a goal on line one and a task per additional line. Use Shift+Enter for a newline. Assign tasks to people, who decide when to run their agents. |
| **Run in parallel** | Select open tasks and a provider per task. Up to three run concurrently per local batch. Team drafts stay separate until review. |
| **Review** | Compare each proposed file. The creator, assignee or room owner can approve publication or request changes. |
| **File locks** | See current writers, queued members and local agent labels. A writer waits for a lease before reading a file for editing. |
| **Retry sync** | Retry missing transfers or select a conflict to compare and repair it with a local backup. Save dirty editor buffers first. |
| **Run preview** | Choose a shared npm dev, start or preview script. Confirm the port and review the command. Installation is optional. The browser opens after a local listener appears. Select the action again to stop. |
| **Save checkpoint** | Save shared files, pending review drafts, tasks, detected npm commands and the latest 100 memory notes to a separate Git branch. |
| **Resume project from Git** | Open an empty trusted folder, choose a checkpoint and get a new invitation. Assignments reset and interrupted tasks return to open. |
| **Restore files** | Select files to roll back in an active room. Inspect the proposed changes before publishing. |

### Agents and attachments

Managed Codex, Claude Code and Gemini CLI adapters require macOS. Antigravity CLI is supported on macOS and has a Windows adapter with portable tests. A physical Windows run is still needed. Compatible VS Code language models can be used where available. Use a supported signed-in provider on each computer that runs agents. Account limits and possible provider charges apply.

**Quick Codex** defaults to low reasoning effort when you select a Codex model that lists support for it. For harder tasks, turn off `agentCollab.quickCodex` in VS Code settings. Automatic uses the CLI default. Room chat shows the last reported activity, including lock waits, approvals and peer confirmation.

Managed agents can request up to six new files together. After you select **Allow managed edits this session**, up to three independent files can sync at once. Drafts also use parallel creation. Individual approvals stay sequential. The broker locks each path separately and never creates over an existing file. If a file fails, the broker stops starting new files and reports which ones finished, including any already in progress. Managed Codex can also send targeted replacements against the latest locked copy.

Room chat supports up to four files per turn. Attach PDF, DOCX and supported text files. PNG, JPEG and WebP images up to 5 MiB require Codex CLI. Codex gets the original document and extracted text when available. Other providers read text in sections of 16,000 characters. Scans may need OCR. Attachment names and agent responses are shared. Avoid confidential material.

**External chat integrations** is an optional bridge for separately installed agents. These external processes retain ordinary OS access. Use managed Room chat for broker enforcement. Preview and installation tasks also run outside the agent sandbox. Inspect lifecycle scripts before approving them. With a lockfile installation runs `npm ci`, which replaces installed modules. Otherwise it uses `npm install --package-lock=false`. The extension does not provision the Node runtime.

## How synchronization works

Each group room uses one SQLite-backed Durable Object to coordinate membership, leases, file versions, tasks and memory. Chat uses the coordinator connection. File bytes travel directly between members over WebRTC. Some networks require a TURN relay. No paid relay is bundled.

1. The broker binds a grant to a local run. The coordinator issues a fencing token and a renewable 30-second lease. Writers reread the file under the lease.
2. The writer stores the new version and a second member verifies and stores it. The coordinator checks the base version, lease, replica receipt and applicable task revision before committing and releasing the lock together.
3. Other devices fetch the confirmed bytes from an available member. Changes made by unrelated editors or terminals stay local and can block sync until reviewed.

**Publishing requires two reachable members.** One person can read, preview and prepare drafts alone. Multi-file publication is per file. If another writer changes a later file, earlier commits remain. Review and retry against the new base. Keep draft authors online until a reviewer has downloaded the draft or saved it in a checkpoint.

### Limits and recovery

The shared workspace supports up to 10,000 entries. Each supported UTF-8 file is limited to 4 MiB. Hidden paths, linked files, build outputs, dependencies and unsupported formats are excluded. A few configuration files such as `.gitignore` are allowed. Git ignore rules do not determine what a host shares. Inspect the full file list before approving it.

Checkpoints are explicit and use `agent-collab/<project>` branches in an existing Git repository. Use a private remote and your existing Git credentials. The working branch and staging area stay untouched. Anyone with Git access can read checkpoint contents independently of room membership. Changes made after a checkpoint require a member with the latest bytes. The picker shows up to 50 checkpoints. A snapshot including drafts can contain 64 MiB. A board supports 100 tasks and each draft supports 256 file changes, subject to metadata limits.

## Build and operate

```sh
npm ci --ignore-scripts
npm test
npm run package
```

Packaging requires Python 3.10+. It produces a VSIX and SHA-256 checksum. See [CONTRIBUTING.md](CONTRIBUTING.md) for integration tests and [the release checklist](RELEASING.md) before distribution. The optional Python service in `signaling/` supports legacy two-person rooms only.
