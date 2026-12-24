# Data flow and retention

When deciding whether to join a room, consider each recipient separately.

| Recipient | What it receives | Retention |
| --- | --- | --- |
| Room coordinator | Connection metadata, member names, file paths and hashes, locks, task metadata, prompts, replies, activity, attachment names and memory notes | Group room records expire after 24 hours. The Worker relays chat without storing a transcript. Hosting providers can retain infrastructure logs independently. |
| Room members | Shared workspace contents, requested review drafts, chat, tasks, progress and member names | Each device can keep its local copies after disconnecting. |
| Selected agent provider | Task text, relevant workspace data, recent conversation or handoffs, chosen attachments and tool results as needed | Depends on the provider and account. |
| Git repository | Explicit checkpoints of shared files, pending drafts, task data, recent notes and detected run commands | Persists in Git history until removed by repository administrators. |
| Network services | The configured STUN or TURN service and other peers can learn connection addresses | Depends on network operators. |

The default coordinator is `agent-collab-signaling.agent-collab-vscode.workers.dev`. The default STUN server is `stun.cloudflare.com`. Set `agentCollab.signalingUrl` and `agentCollab.iceServers` to use your own services. The display name defaults to the machine hostname. Change `agentCollab.peerName` before joining to use another name.

## On your computer

VS Code SecretStorage holds group membership credentials. Workspace state includes up to 40 recent chat turns per room, model preference and checkpoint destination. Extension storage holds backups and hash-verified file caches. These can remain after a room expires. Disconnect before cleaning up local data. Preserve needed recovery copies first. Removing the extension alone does not revoke access for other members.

Attachments are read on the sender's computer. The model can quote an attachment in a shared reply or copy material into a file. The extension shares attachment names with the room. Temporary agent folders are removed on normal completion. An interrupted process can leave temporary files behind.

The optional external chat bridge updates the selected tools' configuration files. Local preview tasks run with the current user's permissions. The legacy FastAPI backend stores notes separately and can use Supermemory if explicitly configured. See its README for details.
