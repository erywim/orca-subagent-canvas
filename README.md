# Subagent Canvas

A right-sidebar panel that draws the subagent trees of the agent chats on screen, one root node
per visible chat tab. Split panes therefore get one root each — background tabs stay off the
canvas. It reads DeepSeek Harness (`~/.dsh`) and Claude Code (`~/.claude`) session logs
directly; it never asks an agent for anything.

- One card per session, Task subagent and Workflow run, with status, model, elapsed time,
  tokens and agent counts.
- Click a session or subagent card for its activity timeline. Click a Workflow card to expand or
  collapse its member agents in place; its details button opens the run's phases and member list,
  and any member opens that agent's transcript.
- Live updates are push-driven: Orca events plus OS file notifications, with a slow safety poll.
- Pan/pinch/zoom, fit, a hide-finished filter, and a responsive vertical tree in narrow sidebars.

## Install

Requires Orca 1.4.260 or newer and Claude Code and/or DeepSeek Harness on the same machine.

From a folder:

```sh
orca plugin install /path/to/orca-subagent-plugin
```

From the public Git repository:

```sh
orca plugin install erywim/orca-subagent-canvas
```

Orca asks you to approve the plugin's grants (workspace and agent read, own settings) the first
time it loads. The canvas shows whatever the person's own `~/.claude` / `~/.dsh` stores contain:
the plugin bundles no data, makes no network calls, and sends nothing anywhere.

The visible-tab reader uses Orca's local state database. If another Orca version changes that
schema, the canvas says so and falls back to every open session. Remote/SSH workspaces are not
read, and two separate OS windows follow the focused one. A WSL workspace is reported as local by
Orca; the canvas recognises its `\\wsl.localhost\` / `\\wsl$\` path and says that it cannot read the
distro's stores, rather than showing an empty canvas. The plugin has been developed and verified
on macOS; the Windows and Linux path and watcher code is implemented but not exercised on those
systems yet.

## Which sessions it shows

The canvas follows the chat tabs the person can actually see: Orca stores, for every pane in the
focused workspace, which tab is active, and each active agent chat becomes a root. A workspace
with one chat shows one tree; a split workspace with two chat panes shows two. Tabs in the
background — including other chats of the same workspace — are not drawn. Trees are ordered by
what Orca reports: a `blocked` agent first, then `working`, `waiting` and `done`, with the
freshest state change, status event or transcript write first. The top tree is the primary
session.

Orca's plugin API does not expose the pane layout, so the worker reads Orca's own read-only tab
state (`profile-state.db`) and its chat-to-transcript records (`agent-session-domain.db`) to map
each visible tab to a harness session. If that state cannot be read, the canvas falls back to
every open session Orca reports and says so in the banner.

The host API names one focused workspace. In a single window (including split panes) that is the
workspace on screen. With two separate OS windows, both sidebars follow whichever window has
focus, because the plugin cannot see per-window focus.

Orca's own one-shot runs (chat naming, dictation cleanup) are hidden, as they are from Orca's
Session History. The session button can pin a single session from the full recent list (the
canvas then shows just that tree) or return to the chats on screen. Pinning clears when the
workspace changes.

A Claude Workflow run is drawn as **one card**, not one card per agent: the card carries the
run's own summary, status, duration, tokens and agent count. Click the card to expand its member
agents in place and click again to collapse them; the small ⓘ button opens the run's phases
(`Review`, `Verify`, …) and member list, and clicking a member opens that agent's transcript. An expanded run shows its whole subtree even while the hide-finished filter is on;
collapse it to hide the finished parts again. This mirrors DeepSeek Harness, which renders a workflow run as a
collapsible node and keeps completed levels collapsed instead of producing a long chain. A
retried `subagent-N` inside one run replaces its earlier invocation, so the member list has one
row per numbered agent.

## Refresh

The panel does not poll for content. Orca publishes events for agent status and workspace
changes, which the worker forwards as `canvas.invalidate`. Orca has no event for an intra-
workspace tab switch, a split change, or a transcript write, so the worker watches the local
files those changes land in and pushes an invalidate when one of them changes:

- Orca's profile database and chat-record database, including their SQLite `-wal` files, for
  tab switches, splits and new chat-to-transcript mappings. On macOS a folder watcher does not
  see writes through Orca's already-open database handles, so the files are watched directly.
- The workspace's Claude Code project folder (`~/.claude/projects/<encoded-cwd>/`) and DeepSeek
  Harness project folders, recursively, for new roots, subagent files and Workflow runs.

Notifications are debounced (layout ~150 ms, transcripts ~300 ms) and capped at roughly two
snapshots a second while agents write; idle costs nothing. Transcript writes are filtered to the
roots actually on the canvas, so another chat in the same workspace writing in the background
does not redraw it. A 10 s fallback poll covers a missed notification and lets a silent running
agent turn `inactive` after `staleAfterSeconds`.

## Develop

```sh
orca plugin types .                                       # generate .orca/types for tsc and editors
orca plugin validate .
orca plugin test .
npx -p typescript@5.9 tsc -p tsconfig.json --noEmit
orca plugin dev watch . --shot /tmp/subagent-canvas-shots # load, stream logs, screenshot each reload
```

Loading it needs approval; `orca plugin dev watch .` prints the exact grants and the `--approve`
fingerprint. `.orca/` holds generated types and dev screenshots; it is git-ignored and should not
be included when sharing the plugin folder.

## Settings

| Key                  | Default   | Meaning                                              |
| -------------------- | --------- | ---------------------------------------------------- |
| `dshHome`            | `~/.dsh`  | Folder that holds the Harness `sessions/` store.     |
| `claudeHome`         | `~/.claude` | Folder that holds Claude's `projects/` store.      |
| `staleAfterSeconds`  | `180`     | Silence after which a running transcript is idle.    |

## Access

`trusted-worker` with `workspace:read`, `agent:read`, `settings:own`, and the
`agent.status.changed` / `workspace.changed` events. The worker reads local transcripts, the
focused workspace's agent list, and Orca's local tab/session state (read-only), and uses
`fs.watch` notifications on those local files. It makes no network calls.

Orca names the publisher after where the plugin is installed from: the GitHub or GitLab owner of
its repository, or `local` for a folder. See
https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md.

## License

MIT; see `LICENSE`. The vendored fzstd decoder keeps its own MIT license in
`src/vendor/fzstd.LICENSE.txt`.
