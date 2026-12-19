# pi-helix-integration

Can stock [Helix](https://helix-editor.com/) share editing context with [@ldelossa/pi-ide](https://github.com/ldelossa/pi-ide) without a custom editor build?

**Status:** feasibility experiment. No working plugin yet.

## First experiment: send a selection

Helix supports [command expansions](https://docs.helix-editor.com/command-line.html) for the buffer name and primary cursor position, and `:pipe-to` can send selected text to a process without replacing it. A keybinding could send a snapshot on demand. This is not a live cursor feed.

1. Run a local bridge that implements the editor side of pi-ide: loopback WebSocket, discovery lockfile, authorization and MCP initialization. Start with a fixed selection to test the protocol independently of Helix.
2. Connect with `/ide` in Pi. Send `selection_changed` and verify that Pi displays the expected file and receives the selection on the next prompt.
3. Replace the fixture with a Helix keybinding and a short-lived helper. Pass selected text via stdin, not shell interpolation. Verify path handling, reversed selections and Unicode columns before claiming exact ranges.
4. Check what happens when Pi requests an edit without a review UI. Never report acceptance or write a proposal automatically.

## What needs deeper editor access?

Automatic selection updates, live reads of unsaved buffers and interactive diff review require more than a one-way keybinding. Evaluate the [Steel plugin branch](https://github.com/helix-editor/helix/pull/8675) if the stock experiment cannot support those workflows. Keep the protocol bridge independent of the editor adapter.

References: [pi-ide protocol schemas](https://github.com/ldelossa/pi-ide/tree/main/protocol) · [Neovim reference implementation](https://github.com/ldelossa/pi-ide.nvim) · [Helix commands](https://docs.helix-editor.com/commands.html)
