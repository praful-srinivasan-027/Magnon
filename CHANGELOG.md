# Changelog

## 0.1.0

First open-source release candidate for the extension and group coordinator.

- Plan shared tasks, assign work to members and run agents in parallel in isolated drafts.
- Review proposals, check file versions again at publication and see active locks and waiting agents in the sidebar.
- Save explicit Git checkpoints and restore an entire project or selected files.
- Compare conflicting local copies, back them up and retry synchronization.
- Let managed Codex use local room tools without a second CLI prompt. VS Code still controls edit approval.
- Batch new files, combine lock and read, and accept targeted edits with immediate sync. Show the last actual activity during long runs and offer Quick Codex for supported models.
- Sync up to three independent new files in parallel for approved sessions and drafts. Wake queued writers on room lock updates and retry transfers promptly when a peer leaves.
- Start approved local npm previews. Read PDF and DOCX attachments in isolated worker threads.
- Separate history and cached files by coordinator. Require secure transport for remote coordinators and promote queued writers when a member is removed.

Upgrade the Worker before distributing the extension. Older group coordinators lack the project board protocol. The VSIX keeps the extension ID `local.agent-collab-vscode` and requires VS Code 1.106 or newer. Existing default-service chat history uses the same keys. Custom services start with separate history and cache directories.
