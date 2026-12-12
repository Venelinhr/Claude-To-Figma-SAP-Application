# Figma Link

Claude Code or Codex plans. A small local bridge + the **Figma Link** plugin execute in Figma.
No API key. No MCP. Free. Separate from the SAP Bridge plugin.

## Set up (once)
```bash
cd figma-link && npm install -g .        # gives the `figlink` command
figlink install                          # start the bridge at every login (recommended)
```
Figma desktop → Plugins → Development → Import plugin from manifest → `figma-link/plugin/manifest.json`.

## Every day
1. `figlink status` → must say ON. If OFF: `figlink start` (or `figlink install` once).
2. Figma: open the file → run **Figma Link**. First time: click **Connect**, type the 6-digit code (shown by `figlink pair-code`).
3. Light is **green** = ready. Open Claude Code or Codex and ask: "Use figlink to build a login card."

| Light | Meaning |
|---|---|
| green | ON, connected |
| yellow | bridge ON, not paired — click Connect |
| red | bridge OFF — copy the command shown, run it in Terminal |
| blue | working on a job (Stop job button) |

## Commands
`figlink start | install | restart | stop | uninstall | status [--json] | pair-code | unpair`
`figlink run ops.json | script file.js | export <id> | ping`
Exit codes: 0 ok · 1 failed · 2 usage · 3 OFF · 4 plugin not connected · 5 timeout.
Agents read `AGENTS.md` (`figlink help --agent`).

## Restart
Button in the plugin, or `figlink restart`. Waits at most 10 s, then shows red OFF with the Terminal command.

## Files
`~/.figlink/` (cli-token, plugin.json = hash of the plugin token, port, bridge.log). Bridge listens on 127.0.0.1 only (ports 41790–41799).

## Test
`npm test` (20 tests: server, CLI, restart, op interpreter with a mocked Figma).
