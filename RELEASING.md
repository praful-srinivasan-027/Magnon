# Maintainer release checklist

The GitHub workflow builds and tests artifacts. It never publishes a release, deploys the Worker or uses provider credentials.

1. Check the version and changelog. Keep the extension ID stable. Run the following in a clean checkout with the Node version in `.nvmrc`, npm, Python 3.10+ and Chrome.

   ```sh
   npm ci --ignore-scripts
   npm audit
   npm test
   npm run test:integration
   npm run worker:dry-run
   npm run package
   shasum -a 256 -c agent-collab-vscode-*.vsix.sha256
   ```

2. Review `git status --short`, the tracked file list and commit email. Confirm private documents, credentials, builds and local state are absent. Enable private vulnerability reporting on GitHub. Keep write access to the default branch limited to maintainers and require CI checks for merges.
3. Before rolling out the updated coordinator, record its current version for rollback. Check the target account, Worker name, usage limits and Durable Object binding. Keep query strings out of logs. Run the separate deployment command in the Worker guide only when authorized. Confirm the live health endpoint advertises project support before distributing the VSIX.
4. Run the two-computer rehearsal in [DEMO.md](DEMO.md) with real accounts on macOS and Windows. Include a reconnect, concurrent same-file writes, a membership removal and a recovery from a private Git remote. Record any network that needs a relay. Check the previous client against the new Worker.
5. Publish a versioned GitHub release only after the checks pass. Attach the VSIX and its matching checksum. Keep historical artifacts out of source control. A sideloaded VSIX is separate from a Marketplace publication.
6. If a regression appears, stop distribution, restore the previous Worker version and have affected users reinstall the matching previous VSIX. Preserve checkpoint branches and Durable Object data. Test recovery before resuming distribution.
