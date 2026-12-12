<div align="center">

# ◆ JustCode

**A task board for VS Code that runs Claude Code on every task.**<br>
Own branch per task · approvals on the card · AI review · one-click merge

</div>

![The JustCode board: To do, Needs you, Working, Review and Done lanes](.github/readme/board.png)

## Why JustCode

| | |
|---|---|
| 🗂 **One card per task** | Type what you want. Sprint tasks build on their own branch in their own folder; small backlog tasks work in your project folder. Either way you see the change before it is committed. |
| ⚡ **Quick when it's small** | **⚡ Quick** runs a question or a small edit right away in your project folder: no branch, no review. |
| ✋ **Approvals on the card** | Claude approves what is safe and asks about the rest: **Allow**, **Always allow** or **Deny**. |
| ✅ **Checked before you look** | Your tests run after every step, then an AI reviewer checks the change. Problems go back to Claude first. |
| 🔀 **One-click merge** | Press **✓ Merge** when the review passes. Conflicts are fixed in the task's folder, not yours. |

| Review the work | Plan with Claude |
|---|---|
| ![A task's review tab](.github/readme/task-review.png) | ![The planning panel](.github/readme/planner.png) |
| Each task shows its activity, changes, review and details. | **✦ Plan** turns a goal into small tasks in build order. |

## Install

You need VS Code 1.90 or newer (or an editor built on it, such as Devin or Cursor), [git](https://git-scm.com), and
[Claude Code](https://code.claude.com). The board's setup checklist installs and signs in Claude Code for you.

1. Download the `.vsix` file from the [latest release](https://github.com/JustineQinLao/just-code-ai/releases/latest).
2. In your editor, open the Extensions view (**⌘⇧X** / **Ctrl+Shift+X**), click **⋯**, choose **Install from VSIX…**
   and pick the file.
3. Run **Developer: Reload Window**.

To build it yourself: `npm install && npm run package`, then install the `just-code-<version>.vsix` it writes.

## Quick start

1. Run **JustCode: Open Board**, or click **JustCode** in the status bar.
2. Fix any red line in the **setup checklist**. Each one has a button that fixes it.
3. Type a task, for example *"Add a dark mode toggle to the settings page"*, and press **⌘/Ctrl+Enter** to add and
   run it. For a quick question or a one-line change, press **⚡ Quick** instead.
4. Watch the card move:
   - **Working**: Claude is building.
   - **Needs you**: Claude asked something or wants approval. Answer on the card.
   - **Review**: tests ran and the AI reviewer checked it. Press **✓ Merge**.

Press **?** on the board for the full guide.

## What else it does

- **Plan and sprints:** **✦ Plan** breaks a goal into tasks with a *Done when* checklist, grouped into sprints with a
  progress bar. **▶ Run all** builds them in order, each one after the one it depends on.
- **Your design:** **🎨 Design** writes a design guide from the styles your code already uses, so new screens match.
- **Sources:** attach specs, designs and docs to a task; Claude reads them before it starts.
- **Budgets and rules:** a cost limit per task and sprint, and files Claude may not change, in `.justcode/policy.json`.
- **Stays out of your repo:** everything JustCode keeps is in `.justcode/`, which is never committed.

## Local control center (browser)

One page for all your projects, served on your computer. The home page is the **Overview**:

![The control center Overview: one Needs you inbox, project cards and Running now](.github/readme/overview.png)

- **Needs you:** every permission prompt, question, ready change and stuck sprint from every project's chat and
  sprints, oldest first. Answer in place; there is no need to open the project. Risky or unclear commands (like
  `rm -rf` or `sudo`) need a second click on **Yes, run it**. Each answer shows Sending… and the real outcome.
- **Projects:** each card shows the chat and the sprint on their own lines, so a waiting chat never hides a
  running sprint.
- **Arrange and hide:** press **Arrange** to reorder projects with drag, or ▲ ▼ buttons, in the sidebar and on the Overview. **Hide** takes a project off both; its waiting items still show in Needs you, and **Hidden (n)** shows it again. The order is kept by the service, so every device shows the same list.
- **Running now:** every live chat, sprint and background task, with **Stop**, **Pause** and **Open**.
- **Ask about all projects:** a read-only Main chat drawer in the top bar, on every page.
- While the page reconnects, the answer buttons are off, so you never answer something that already changed.

**Start it:** run **JustCode: Open Local Control Center**, or from a source checkout `node out/cli.js start`
(also `status`, `stop` and `open`). It listens only on `127.0.0.1:7979`; change the port with `--port`.
The sign-in link works once and keeps you signed in for 12 hours. `node out/cli.js open` prints a new one.

**A sprint:** you write a goal, Claude proposes a plan, you approve it with a budget. Tasks then run one after
another in `.justcode/sprints/<id>` on the branch `jc/control-<id>`, each with your checks and an AI review.
Nothing reaches your target branch until you approve one final merge.

Work continues when you close the tab or VS Code, but not while the computer sleeps or is off. The service
and the board must not run the same project at once. If you see "owned by another JustCode process", close
that project's board, or if that process is gone, delete `.justcode/runner.lock` in the project and try again.

## Safety

- Every change waits for you: a branch task until you press **✓ Merge**, a task in your project folder until you
  press **Finish** (commit) or **Discard**.
- Before JustCode commits, it checks the change for keys and tokens and stops if it finds any.
- `.env` files, keys and `node_modules` stay out of git. Your `.gitignore` is not changed.
- *Bypass permissions* (no approvals at all) asks you to confirm before it is turned on.
- An `ANTHROPIC_API_KEY` in your environment is not used unless you choose **JustCode: Use an Anthropic API Key**.

## Troubleshooting

- **A red line in the setup checklist:** press the button next to it.
- **`claude` is not found:** set `justCode.claudePath` to its full path.
- **A task waits under Needs you:** open the card and answer, or press Allow or Deny.
- **Merge conflict:** press **Resolve with Claude** on the card.
- **Something else:** open View › Output › *JustCode* for the log, or press **?** on the board.

## Limits

- Windows has not been tested yet.
- Using a Claude plan login through the Agent SDK is meant for your own use. Anthropic's terms do not allow offering
  claude.ai login inside products you distribute to others without their approval; use an API key for that.
