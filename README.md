# pi-helix-integration

Share unsaved selections from [Helix](https://helix-editor.com/) with [pi-ide](https://github.com/ldelossa/pi-ide). Choose the **Steel Scheme plugin** for native commands, opt-in selection tracking and interactive diff review, or the stock Helix adapter for manual snapshots. Both use the same local bridge.

## Install the bridge

Requires a Unix shell, `hx` on PATH, Node.js 22.19+ and Pi. In this checkout:

```sh
npm ci --omit=dev --legacy-peer-deps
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
| `:pi-send` | Send the current primary selection once. |
| `:pi-follow` | Send now and on selection changes, including cursor movement. |
| `:pi-clear` | Stop following and clear Pi's snapshot. |
| `:pi-review` | Open the oldest pending proposal as a unified diff in a vertical split. |
| `:pi-accept` | Approve the proposal from its preview buffer. |
| `:pi-reject` | Reject the proposal from its preview buffer. |

Following is off at startup. **While following, navigating into other buffers can share their contents.** Turn it off before opening sensitive files. The Scheme code uses Helix's selection and rope APIs and writes JSON to a separate token-authenticated loopback TCP listener owned by the launcher.

### Reviewing a Pi edit

With Steel connected, ask Pi to edit a workspace file using its `edit` or `write` tool. When Pi reports a pending review, run `:pi-review`. Read the diff and use `:pi-accept` or `:pi-reject` in that split. Run `:pi-review` again for the next queued proposal. This is the legacy pi-ide `openDiff` protocol, not in-place draft revision.

**Approval returns the original proposal to Pi; only Pi writes the source.** Wait for Pi to confirm the save. If the source is open, check for unsaved edits before using `:reload` to refresh it. Approval is blocked for a dirty source or preview and if the file changed on disk. Do not edit or save the preview. Closing its buffer (`:bc`) rejects; closing only a view can leave the buffer pending.

Reviews support up to eight pending workspace text files (UTF-8, 256 KiB per version), not symlinks or renames. Temporary previews live in a private directory and are removed on resolution, disconnect or normal shutdown.

## Limits

- Only send text you want included in Pi's model context. All Pi clients connected to this bridge receive it. The snapshot stays in Pi until replaced, cleared or disconnected. There is no replay on connection.
- Use a named buffer and a single selection up to 64 KiB. The stock adapter keeps only the primary selection and leaves it facing forward. The Scheme plugin reads the primary range without changing it. Line numbers are for display, not edit coordinates.
- In stock mode the launcher uses `helix.toml` instead of your normal config. Its shell adapter handles selection metadata as data and delegates other commands to `sh -c`. Text travels on stdin.
- Stock Helix is selection-only and rejects reviews. Neither adapter provides diagnostics, live buffer reads or navigation. Review applies to pi-ide's connected edit/write tools only; it does not sandbox shell commands or other tools.

## How it works

`bridge.mjs` launches Helix and advertises an authenticated loopback WebSocket using a private `<port>.lock` file in `$PI_IDE_LOCK_DIR` (default `~/.pi/ide`). Pi uses MCP `initialize` and `tools/list`. Stock Helix runs `send.mjs` through `:pipe-to`; the bridge forwards `selection_changed` to connected clients. The bridge removes its lock when Helix exits normally.

## Integration test

On Linux with `hx` and util-linux `script` on PATH:

```sh
npm ci --legacy-peer-deps
npm test        # stock hx on PATH
npm run test:steel  # Steel-enabled hx on PATH
```

For a full runtime test, install the `pi` CLI on PATH and run `TEST_PI=1 npm test` or `TEST_PI=1 npm run test:steel`. This starts Pi in RPC mode with the installed pi-ide extension and an isolated agent directory. A loopback mock provider checks that the outgoing request includes unsaved text and the active file, and that the next request omits the editor block after clearing. In Steel mode the fixture also calls Pi's real `write` tool twice in a temporary workspace and checks both approval and rejection on disk. No real provider is contacted.

The default test drives Helix in a pseudo-terminal and uses the actual `IdeClient` from pi-ide. It needs neither a model nor an API key. The development install skips Pi's host peer dependencies because the client alone doesn't need them.
