# pi-helix-integration

Share unsaved selections from [Helix](https://helix-editor.com/) with [pi-ide](https://github.com/ldelossa/pi-ide). Choose the **Steel Scheme plugin** for native commands, opt-in selection tracking and interactive diff review, or the stock Helix adapter for manual snapshots. Both use the same local bridge.

## Install the bridge

Requires a Unix shell, `hx` on PATH, Node.js 22.19+ and Pi. In this checkout:

```sh
npm ci --legacy-peer-deps
```

## Stock Helix

In your project, start Helix through the launcher:

```sh
node /absolute/path/to/pi-helix-integration/bridge.mjs README.md
```

In a second terminal **in the same project**, start Pi with the extension (or just run `pi` if already installed):

```sh
pi -e npm:@ldelossa/pi-ide@0.6.3
```

1. Check that Pi connected to **Helix**. Use `/ide` if it didn't auto-connect.
2. In Helix, press `x` to select a line, then `Space p` to send it. Ask Pi “Explain my selection without using tools.”
3. Press `Space P` (uppercase) to clear the snapshot. Quit Helix normally to stop the bridge.

## Steel Scheme plugin

Use the experimental [Steel branch of Helix](https://github.com/helix-editor/helix/pull/8675), not a stock binary. To build the pinned revision with Rust and Cargo:

```sh
git clone https://github.com/mattwparas/helix.git steel-helix
cd steel-helix
git switch --detach 6be323a8a3f018a13a7809bd922bb21bc0dcb297
HELIX_DISABLE_AUTO_GRAMMAR_BUILD=1 cargo build --locked -p helix-term --features steel
export PATH="$PWD/target/debug:$PATH"
export HELIX_RUNTIME="$PWD/runtime"
```

From your project, run `node /absolute/path/to/pi-helix-integration/bridge.mjs --steel README.md`. Connect Pi as above. The launcher sets `HELIX_STEEL_CONFIG` for this process only, replacing any existing Steel startup scripts. The stock adapter's shell and keybindings are not used.

| Helix command | Action |
| --- | --- |
| `:pi-send` | Share the primary selection without submitting a question. |
| `:pi-send What does this code do?` | Submit a question with the selection. Quotes optional. Requires the prompt receiver below. |
| `:pi-follow` | Send now and on selection changes, including cursor movement. |
| `:pi-clear` | Stop following and clear selected text, keeping the current source file and cursor in Pi. |
| `:pi-review` | Open the oldest proposal at its first change, or refocus the active draft without moving its selection. |
| `:pi-diff` | Compare the current draft to its original, or return to editing. |
| `:pi-next-hunk`, `:pi-prev-hunk` | Select the next or previous block of changed lines in the draft or comparison, wrapping at either end. |
| `:pi-accept` | Approve the contents of the editable draft, including unsaved changes. |
| `:pi-reject` | Discard the proposal and your edits to it. |
| `:pi-status` | Show live added/removed line counts and pending review count in a draft, or diagnostics in a source buffer. |

Following is off at startup. A one-time Steel selection expires when the range changes. A single grapheme is treated as a cursor, not selected text. In follow mode, collapsing the selection switches the widget to the filename. **While following, navigating into other buffers can share their contents.** Turn it off before opening sensitive files. The Scheme code uses Helix's selection and rope APIs and writes JSON to a separate token-authenticated loopback TCP listener owned by the launcher.

### Development workspace

On Linux with tmux, Steel Helix and Pi installed, run `npm ci --legacy-peer-deps` and `bash bin/pi-hx` from this checkout. The launcher loads the repository's `tmux.conf` on a private server, enables pi-ide and `helix-prompts.ts`, and pairs them through a private socket. Questions include the selected text in Pi's conversation history. Use a unique `PI_HX_SESSION` for each independent workspace. Reattaching alone reloads only tmux settings.

- `Alt-h/j/k/l` moves left/down/up/right from either pane. In Pi, `Ctrl-h/j/k/l` also moves when a neighbor exists. Helix keeps its Ctrl bindings, including insert-mode Backspace and newline.
- `F12` is the tmux prefix: `F12 o` switches panes, `F12 c` opens a shell, `F12 d` detaches. `Ctrl-b` remains Page Up in Helix.
- To use a separate terminal for each pane, run `bash bin/pi-hx editor` and `bash bin/pi-hx pi` with the same session name.

### Hot reload on Linux

From another terminal (or `F12 c`), run `pi-hx reload` to reload the Scheme plugin, review and editor RPC handlers, Steel TCP handler, Pi prompt handler and tmux configuration in the running workspace. Use `bash bin/pi-hx` instead of `pi-hx` if the launcher isn't on your PATH. For a named workspace, set the same `PI_HX_SESSION` as at launch.

Run `pi-hx watch` in the foreground for automatic reloads on save. It watches `steel/*.scm`, `reviews.mjs`, `editor-rpc.mjs`, `steel.mjs`, `helix-prompts.ts` and `tmux.conf`. Saves are grouped for 500 ms before the affected handlers or configuration reload. Stop with Ctrl-C. Only watch trusted checkouts: saved Scheme and tmux code executes locally.

Reload keeps Pi connected and preserves unsaved buffers, draft revisions and selection following. Check the terminal for handler errors and the Helix status line for Scheme errors. Changes to the host (`bridge.mjs`), launcher or extension registration still require a restart of the affected process.

### Reviewing a Pi edit

With Steel connected, ask Pi to edit a workspace file using its `edit` or `write` tool. When Pi reports a pending review, run `:pi-review`. Edit the proposed source in the new split with ordinary Helix commands. `:pi-diff` shows a unified comparison snapshot; use it again to return to the draft. Hunk navigation recalculates changes from unsaved draft text. A deletion stops at the gap; use `:pi-diff` to see the removed lines. The status line shows the hunk number and added/removed counts. Navigation uses a normal Helix selection, so editing replaces the selected lines. Accept or reject from the draft; these commands still apply to the whole file. The next queued review opens at its first change. Your main pane stays on the file you were editing, even when the queue spans different files. Only the review split advances. Use `:pi-diff` there to compare a draft with its original. After the last decision the review split closes. If the first save changed the base of a queued proposal, approval is blocked to avoid overwriting the new version. Reject the stale draft and ask for a fresh proposal. `:w` saves the temporary draft only, not the original. The legacy `openDiff` flow is still supported. Staged `openReview` proposals can be read and revised via `getReviewDraft` and `updateDiff`; stale revisions are refused.

**Approval returns the current draft to Pi; only Pi writes the target through review.** Helix automatically reloads the matching clean buffer once the file on disk matches the approved text. If the save cannot be confirmed within about three seconds or you start editing before refresh, the buffer is left alone. Check Pi's save result and your local edits before using `:reload` manually. Approval is blocked for a dirty original or if it changed on disk. Closing the draft buffer (`:bc`, or `:bc!` to discard unsaved edits) rejects; closing only a view can leave the draft pending.

Reviews support up to eight pending workspace text files (UTF-8, 256 KiB per version), not symlinks or renames. Temporary previews live in a private directory and are removed on resolution, disconnect or normal shutdown.

## Experimental editor requests (Steel only)

The bridge queues requests and Steel checks a local marker every 100 ms. Restart the bridge and Helix together when installing this version. The editor advertises workspace buffer reads, visible documents, navigation and walkthroughs with short status-line notes. `readEditorBuffer` can share unsaved text from loaded workspace documents, even when selection following is off. Only connect trusted Pi sessions. Buffer reads are capped at 524,288 characters and returned in revision-bound pages.

The LSP adapter targets the focused file only. It lists attached servers and attempts read-only queries (symbols, hover, definitions, declarations, implementations, references, highlights and signature help). Server capabilities vary. No LSP edits or commands are executed. Steel provides diagnostic counts, not full messages or locations; use `:pi-status` for counts. Native synchronized diff highlighting, inline deletion decorations and floating walkthrough panels are not implemented.

## Limits

- Only send text you want included in Pi's model context. All Pi clients connected to this bridge receive it. The snapshot stays in Pi until replaced, cleared or disconnected. There is no replay on connection.
- Use a named buffer and a single selection up to 64 KiB. The stock adapter keeps only the primary selection and leaves it facing forward. The Scheme plugin reads the primary range without changing it. Line numbers are for display, not edit coordinates.
- In stock mode the launcher uses `helix.toml` instead of your normal config. Its shell adapter handles selection metadata as data and delegates other commands to `sh -c`. Text travels on stdin.
- Stock Helix is selection-only and rejects reviews. Review applies to pi-ide's connected edit/write tools only; it does not sandbox shell commands or other tools.

## How it works

`bridge.mjs` launches Helix and advertises an authenticated loopback WebSocket using a private `<port>.lock` file in `$PI_IDE_LOCK_DIR` (default `~/.pi/ide`). Pi uses MCP `initialize` and `tools/list`. Stock Helix runs `send.mjs` through `:pipe-to`; the bridge forwards `selection_changed` to connected clients. The bridge removes its lock when Helix exits normally.

## Integration test

On Linux with `hx` and util-linux `script` on PATH:

```sh
npm ci --legacy-peer-deps
npm test        # stock hx on PATH
npm run test:steel  # Steel-enabled hx on PATH
```

For a full runtime test, install the `pi` CLI on PATH and run `TEST_PI=1 npm test` or `TEST_PI=1 npm run test:steel`. This starts Pi in RPC mode with the installed pi-ide extension and an isolated agent directory. A loopback mock provider checks that the outgoing request includes unsaved text and the active file, and that clearing removes the selection while keeping the filename in Steel mode. In Steel mode the fixture also calls Pi's real `write` tool twice in a temporary workspace and checks both approval and rejection on disk. No real provider is contacted.

The default test drives Helix in a pseudo-terminal and uses the actual `IdeClient` from pi-ide. It needs neither a model nor an API key. The development install skips Pi's host peer dependencies because the client alone doesn't need them.
