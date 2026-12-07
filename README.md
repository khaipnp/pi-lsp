# pi-lsp

Language-server diagnostics for Pi. After every successful `edit` / `write`, the file is synced to its
language server and any **errors** are appended to the tool result, so the model sees and fixes them in the same turn:

```
LSP (typescript) reports 1 error(s) in src/a.ts:
src/a.ts:1:7 [typescript] Type 'string' is not assignable to type 'number'.
```

Footer status (key `lsp`, shown on the second line of [pi-statusline](https://github.com/khaipnp/pi-statusline)
when "Other extension statuses" is on):

```
LSP typescript ✓ python 2E rust …
```

`…` starting, `✓` no errors, `NE` N errors in files touched this session, `✗` failed to start.

## Servers

Started lazily, one per (server, project root), only if the binary is found in `node_modules/.bin` (walking up) or `PATH`:

| Name       | Command                               | Files |
|------------|---------------------------------------|-------|
| typescript | `typescript-language-server --stdio`  | ts, tsx, js, jsx, mjs, cjs, mts, cts (needs `typescript` ≤ 6 in the project) |
| python     | `pyright-langserver --stdio`          | py, pyi |
| rust       | `rust-analyzer`                       | rs |
| go         | `gopls`                               | go |
| svelte     | `svelteserver --stdio`                | svelte |

### Missing servers

When the agent edits a file whose server isn't installed, a heads-up appears above the editor (the agent keeps working):

```
● LSP for svelte isn't installed (svelteserver). Install it?
  1 Yes   2 No   0 Dismiss
```

Press the key while the editor is empty:

- `1` runs the install command (below), then checks the file right away.
- `2` skips it for this session.
- `0` never asks again for that server (adds it to `dismissedInstall` in `~/.pi/agent/lsp.json`).

If an installed server fails to start (e.g. the project has no `typescript`), a warning shows the reason once.

| Name       | Install command |
|------------|-----------------|
| typescript | `npm install -g typescript-language-server` |
| python     | `npm install -g pyright` |
| rust       | `rustup component add rust-analyzer` |
| go         | `go install golang.org/x/tools/gopls@latest` |
| svelte     | `npm install -g svelte-language-server` |

### Configuration

Override, add or disable servers in `~/.pi/agent/lsp.json` (`install` is optional and enables the heads-up):

```json
{
  "python": {
    "command": ["basedpyright-langserver", "--stdio"],
    "extensions": [".py"],
    "roots": ["pyproject.toml"],
    "install": ["pip", "install", "basedpyright"]
  },
  "go": false,
  "dismissedInstall": ["svelte"]
}
```

Waits up to 15 s for a server to start (first edit only) and 3 s for diagnostics after each change; Esc cancels the wait.
Slow checkers (e.g. rust-analyzer's `cargo check`) may not finish within that window.

## Install

```bash
pi install git:github.com/khaipnp/pi-lsp
```

Pin a release for a stable install:

```bash
pi install git:github.com/khaipnp/pi-lsp@v0.2.0
```
