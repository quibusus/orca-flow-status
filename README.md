# Flow Status for Orca editor

**See where your work stands without scrolling back through the chat.**

Flow Status is a free plugin for [Orca editor](https://orca.dev), the open-source editor for running coding agents side by side. It adds a **Flow** panel to the sidebar that reads your [Claude Code](https://claude.com/claude-code) sessions and shows what is done, what is still open, and which steps you have not taken yet.

![Flow Status: the Flow panel with a plan of six tasks, three of them done and one running](images/cover.png)

[Install](#install) · [Set up your steps](#steps-extracted-defined-or-both) · [How it works](#how-it-knows) · [What it can access](#access) · [Report a problem](https://github.com/quibusus/orca-flow-status/issues)

## What you see

- **Plan**: the tasks of the plan being worked on, and which are done.
- **Your requests**: what you asked the agent for, and what it is working on now.
- **Still open**: the last list of remaining work the agent gave you.
- **Pull requests**: the PRs for this work, with their state, review, checks and conflicts.
- **Steps**: what your repository asks for, such as code review, and whether each one ran. AI can extract them from your docs, you can define them yourself, or both.

Did you change files after the code review? The review then shows as **outdated**, with the number of files changed since.

![Pull requests with their checks, next to steps where the code review is outdated](images/steps.png)

## Install

You need [Orca editor](https://orca.dev) 1.4.259 or newer, and Claude Code. For the state of pull requests, also install the [GitHub CLI](https://cli.github.com) and sign in.

**In Orca editor:** open **Settings → Plugins**, choose **Add plugin**, then **From a Git URL…**, and paste:

```
https://github.com/quibusus/orca-flow-status
```

**Or in a terminal:**

```sh
orca plugin install quibusus/orca-flow-status
```

The plugin runs its own code, so Orca editor first lists the access it asks for. In a terminal, it then prints the command that approves it. See [Access](#access) for what the plugin reads and runs.

Then open a workspace and choose the flag icon in the right sidebar, or run `orca plugin open quibusus.flow-status`.

## Steps: extracted, defined, or both

| | How | Good for |
|---|---|---|
| **Extracted** | Press "Find steps with AI". Claude reads the repository's docs, such as `CLAUDE.md`, and lists the steps they describe. | Starting without any setup |
| **Defined** | List them in `.orca-flow.json`. | A fixed order, shared with your team |
| **Both** | Define the ones that matter and let AI add what your docs also ask for. | Catching what your file misses |

With both, your own steps come first and in your order. AI only adds steps your file does not have, and they are listed apart under "Found by AI". Either way, Flow checks by itself whether a step ran, if it can be recognized by a skill, command or subagent.

### Extract steps with AI

"Find steps with AI" sends the repository's `CLAUDE.md`, `AGENTS.md`, `CONTRIBUTING.md`, pull request docs and skill names to Claude, and lists the steps they describe that your file does not have. It runs only when you press it, through your own `claude` command, and uses your Claude plan. Claude gets no tools.

What it finds is kept in the plugin's storage, shared by all worktrees of the repository, and shown apart under "Found by AI" with the rule each step comes from. It can be wrong: remove a step, or copy the good ones into `.orca-flow.json`.

### Define steps yourself

Put `.orca-flow.json` at the root of the repository (or of a folder workspace). A linked worktree without one uses the file in the main checkout:

```json
{
  "steps": [
    { "name": "Code review", "skills": ["code-review"], "recheckAfterChanges": true },
    { "name": "PR", "commands": ["gh pr create"] },
    { "name": "Tested by hand" }
  ]
}
```

| Field | Meaning |
|---|---|
| `name` | Shown in the panel. Required and unique. |
| `skills` | Skills or slash commands that count as this step. `code-review` also matches `some-plugin:code-review`. |
| `commands` | Shell commands that count, matched from their start. `prettier` also matches `npx prettier`. |
| `agents` | Subagent types that count, such as `react-reviewer`. |
| `recheckAfterChanges` | Show the step as outdated once files change after it ran. |

List the steps in the order you take them. If a later step ran and there is no sign of an earlier one, the earlier one moves to "Not seen here" and no longer counts. Steps with `recheckAfterChanges` and steps you tick yourself always stay in the list.

A step with no `skills`, `commands` or `agents` gets a "Mark done" button.

## How it knows

It reads the Claude Code session files of the workspace (`~/.claude/projects`), so work done before the plugin was installed counts too.

<details>
<summary>The exact rules for plans, requests, pull requests and steps</summary>

- **Plan tasks** come from the plans in `docs/plans/`, `docs/superpowers/plans/` or any other `plans` folder under `docs/`. A task is done when the superpowers ledger or the session says `Task N: complete`, when all its boxes are ticked, or when `TODO.md` ticks `Task N` in the section that links to the plan. A commit such as `MQTT Task 10: ...` shows a task is being worked on. "Likely done" means a later task started but nothing recorded this one as complete.
- **Your requests** are your messages in the sessions. A reply that only agrees, such as "yes" or "go ahead", continues the request before it. "Answered" only means the agent ended its turn; the result can still be wrong.
- **Still open** is a list under a heading such as "Still open" or "Still to do" at the end of a turn. Nobody checks it against the code, so the panel says how old it is and how many requests came after it. It disappears after ten.
- **Pull requests** are the ones the sessions created with `gh pr create`, plus any for the branch that is checked out. A PR a session only looked at is not listed. Their state comes from GitHub through your own `gh` command on this computer, also for a workspace on another machine. While the panel is visible, open ones are refreshed about once a minute. Without `gh`, or without a login for that host, only the link is shown.
- **Steps** count when the skill, command or subagent was used and did not fail. A step that ran can still have had a bad outcome.
- A review typed as `/code-review` counts once its result is in, even if it ran in the background. If "fix all" or the like is the first thing you say after it, those fixes belong to the review and do not make it outdated.
- `gh pr create` also counts when the branch that is checked out has a pull request on GitHub.
- In a folder with several repositories, a command counts for the repository it ran in. Skills count for all of them. A repository's own skills are not registered there, so give such a step the script its skill runs as a command.
- **Outdated** ignores commits of already reviewed files, switching branches, merges, plans and the steps file. A rebase onto newer work can mark a review outdated.
- In a main checkout only sessions on the current branch count; on `main` or `master`, only the latest session.

</details>

## Other machines

A workspace on another machine is read there, over your own SSH setup: the plugin asks the `orca` command which machine it is on, then reads session files, plans, documentation and git state with plain shell commands. That machine needs only a shell, `git` and `gzip`, and nothing is written to it. With `perl` there too, screenshots in the session files are not sent, which makes the first read much faster. The steps file belongs in the repository on that machine.

## Limits

- Claude Code only: Codex and other agents are not read.
- Workspaces on another machine need an SSH connection that Orca editor knows and that works without a password prompt.
- Sessions started in a subfolder of a repository are not found.

## Access

It runs as a trusted worker, so Orca editor asks for approval. It reads session files and repositories, runs read-only `git` commands, and writes only to its own storage. It uses the network for three things: SSH to the machine a workspace is on, `gh` to read the state of pull requests, and `claude` when you press the AI search.

## Develop

Issues and pull requests are welcome. To work on the plugin, clone this repository and run:

```sh
npm install
orca plugin types .
npm run typecheck
orca plugin test .
orca plugin check .
orca plugin dev watch .
```

## License

[MIT](LICENSE)
