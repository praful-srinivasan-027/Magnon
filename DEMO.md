# Two-person rehearsal

Run `npm run project:demo` after installing dependencies on macOS, or install the matching build on two computers connected to an updated coordinator. The development demo opens Alice and Bob with a sample npm app in Alice. Use disposable trusted folders.

1. In Alice, click **Agent Collab → Host a room**. In Bob, choose **Join a room** and paste the invite. Alice approves sharing the files. Bob should see the app without prompting an agent.
2. In Alice choose **Project → Run preview**, accept port 43127 for the sample app and select **Run only**. The browser should show “Hello from the room”. Stop it with **Run preview**.
3. With a signed-in managed agent on each machine, paste the following in Alice's Room chat and choose **Plan**.

```text
Make the demo easier to try
Add a /health route to server.js that returns JSON
Document the start command and port in README.md
```

4. Assign one task to each person. Each selects **Run in draft** on their own computer. Watch shared chat and **Project → File locks**. The shared files should remain unchanged until review.
5. Open the review, compare the files and select **Back to changes**. Approve the proposals. Both copies should converge. Start preview and check the new route.
6. Test a conflict in disposable folders by editing a tracked file locally on Bob, then approving a managed update to the same file on Alice. In Bob's Project view, inspect the conflict, approve **Back up and repair** and verify the local backup.
7. Save a checkpoint. For the local demo, the repository path is printed by the launcher. Disconnect, open an empty folder in the same development profile and use **Resume project from Git** with that repository. The recovered files and board should appear with a new invite.

Use the local automation in [CONTRIBUTING.md](CONTRIBUTING.md) for repeatable synthetic tests without model usage. A successful local rehearsal does not verify network traversal between physical devices.
