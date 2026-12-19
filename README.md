# pi-helix-integration

Send a selection from stock [Helix](https://helix-editor.com/) to [pi-ide](https://github.com/ldelossa/pi-ide) without saving the buffer. This experiment uses a launcher and two keybindings, not a custom editor build.

## Try it

Requires a Unix shell, `hx` on PATH, Node.js 22.19+ and Pi. In this checkout:

```sh
npm ci --omit=dev --legacy-peer-deps
```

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

## Limits

- Only send text you want included in Pi's model context. All Pi clients connected to this bridge receive it. The snapshot stays in Pi until replaced, cleared or disconnected. There is no automatic tracking or replay on connection.
- Use a named buffer and a single selection up to 64 KiB. Sending keeps only the primary selection and leaves it facing forward. Line numbers are for display, not edit coordinates.
- The launcher uses `helix.toml` instead of your normal config. Its shell adapter handles selection metadata as data and delegates other commands to `sh -c`. Text travels on stdin.
- No diagnostics, live buffer reads, navigation or diff UI. **Use this for questions, not edits.** pi-ide routes edits through review while connected; this bridge rejects review requests. It does not sandbox Pi or block other tools from writing files.

## How it works

`bridge.mjs` launches Helix and advertises an authenticated loopback WebSocket using a private `<port>.lock` file in `$PI_IDE_LOCK_DIR` (default `~/.pi/ide`). Pi uses MCP `initialize` and `tools/list`. Helix runs `send.mjs` through `:pipe-to`; the bridge forwards `selection_changed` to connected clients. The bridge removes its lock when Helix exits normally.

## Integration test

On Linux with `hx` and util-linux `script` on PATH:

```sh
npm ci --legacy-peer-deps
npm test
```

The test drives Helix in a pseudo-terminal and uses the actual `IdeClient` from pi-ide. It needs neither a model nor an API key. The development install skips Pi's host peer dependencies because the client alone doesn't need them.
