# Security policy

The supported target is the latest 0.1.x extension paired with the Worker from the same source revision. The Python service and pair-room protocol are legacy development options.

## Report privately

Use **Security → Report a vulnerability** on the GitHub repository when private reporting is available. If that option is missing, ask the maintainer to enable private reporting in a public issue without revealing any technical details. Never post working room invitations, tokens, personal files, live exploit details or logs with credentials. Include affected versions and a minimal synthetic reproduction in the private report.

## Trust boundary

- Only join trusted collaborators and coordinators. Anyone with an invitation can enroll until the room expires or the owner rotates it. Revocation ends future room access. It cannot erase files or histories already copied by a member.
- Room locks protect writes made through the broker. Other editors, shells, installed extensions, external agent integrations and locally approved preview scripts have normal access to the checkout. Use a separate, disposable folder for unfamiliar code.
- WebRTC carries file contents. The coordinator handles room identity, signaling, chat, tasks, notes, version hashes and file paths. Use TLS outside localhost. Credentials appear in request URLs for some operations. Keep query strings out of logs, diagnostics, proxies and screenshots.
- Checkpoint branches are readable by everyone with repository access. Inspect the full room snapshot, including ignored files and task notes. Do not publish confidential projects to public repositories.
- Agents receive code and may follow misleading instructions in documents, messages or handoffs. Review diffs and deletion prompts. Never run an unfamiliar preview or dependency install without inspecting its scripts.

If an invite leaks, remove unknown members and start a new room if exposure is uncertain. Revoke exposed credentials at their issuer. Restrict repository access separately. Review recent Git checkpoints and local backups for unintended changes.
