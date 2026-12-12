# Figma Link — handoff (read this first)

## What it is
Figma Link lets Claude Code or Codex change a Figma file **without MCP and without an API key**.
- The agent runs a shell command: `figlink run ops.json` (or `figlink script file.js`).
- A small **bridge** on this Mac (127.0.0.1, port 41790–41799) queues the job.
- A **Figma plugin** ("Figma Link") inside Figma picks up the job, runs it in the open file, and sends the result back.
- Cost: zero model cost in the bridge. Speed: milliseconds to about one second for normal jobs.

It is a **separate project** from the SAP build system. Do not import code from `../build`, `../bridge`, `../plugin/sap-bridge*`.

## Why the plugin must be open
Figma only lets code change a file through a plugin. One plugin runs at a time in a file: starting another plugin stops Figma Link. The bridge keeps running, but jobs fail until Figma Link is started again. Figma does not allow a truly background plugin. Do not try to work around this.

## Parts and where they live
| Part | File | Notes |
|---|---|---|
| CLI | `bin/figlink.js` | `start`, `install`, `status`, `pair-code`, `run`, `script`, `export`, `library`, `restart`, `stop` |
| Bridge server | `lib/server.js` | pairing, job queue, library store (`~/.figlink/library.json`) |
| HTTP client | `lib/client.js` | used by the CLI and tests |
| Plugin main thread | `plugin/code.js` | op interpreter, script RPC, library wiring, Load all, auto-add, minimised view |
| Plugin panel | `plugin/ui.html` | status light, Library box, +, Add link, Scan / Load all, Stop, auto-add checkbox |
| Manifest | `plugin/manifest.json` | id `figma-link-bridge-dev`, permission `teamlibrary` |
| Agent guide | `AGENTS.md` | the op format and rules. Codex and Claude read it |
| Claude command | `.claude/commands/figma-link.md` | `/figma-link` slash command |
| Tests | `test/*.test.js` | 21 tests (`npm test`) |
| Validation scripts | `validation/` | live test scripts used in the real file (not part of the product) |

## Daily use
1. `figlink status` → must say ON.
2. Figma: open the file, run **Plugins → Development → Figma Link** (once per file session).
3. Pair once: panel → **Connect** → type the code from `figlink pair-code`.
4. Ask the agent to build. The agent uses `figlink run`.

## Library use (kit, components, colours, fonts)
- **Components:** Figma gives the plugin no list of library components. The plugin can use:
  - components wired by name (**+ from selection**, **Add link**, **Scan file**, **Load all**)
  - the library name is the box text; the plugin cannot read the real library name for a component. Use the name shown in Figma's Design panel.
- **Variables (colours, numbers, font families):** the plugin lists them (`listVariables`) and imports one by name (`importVariable`). Then `bindVariable` uses it. Tested: colour and font family bound in one run.
- **Text styles and component sets:** the plugin API does not list them. Not possible for "all". Components used in the file can be scanned.
- Agent syntax:
```json
[{"op":"importVariable","library":"SAP Web UI Kit","name":"Font/Family/sapFontFamily","as":"font"},
 {"op":"instance","library":"SAP Web UI Kit","name":"Menu Button / Form Factor=Compact, Type=Primary, Interaction State=Regular","parent":"$box"}]
```

## What is tested (in Figma, copy file "SAP Web UI Kit (Copy)")
- Attach by selection (+) and by link (Add link): yes.
- Use component by name in a batch: yes (Menu Button, Object Status).
- Import colour variable by name and bind it to a fill: yes.
- Import font family variable and bind it to text: yes.
- Create frames, text, auto-layout, export PNG: yes (export failed once with a Figma connection error, outside the plugin).
- Scan 415 components on a copy page: yes. The demo page with ~79,000 instances is too slow to scan.
- Minimised view: tested in browser only; not yet in Figma window.

## Known limits and risks
- Plugin must be open; one plugin at a time per file.
- Two open copies of Figma Link (two files) can show different lists. Each job reloads the saved list, but close extra copies.
- Big scans block the queue. Use **Stop loading**.
- Importing 960 variables one by one, in one button press, is too slow. Use on-demand `importVariable`.
- Figma window position and minimum size are controlled by Figma, not the plugin.

## Next tasks (not done)
1. **Relaunch button:** plugin puts a "Relaunch Figma Link" button on the page (`figma.createRelaunchButton`) so the agent's failure message can point to one click.
2. **Panel polish:** check the minimised light in the Figma window; check the window size limit.
3. **Full library test:** repeat the all-types test (colour, font, component) after each change.
4. **Cleanup:** delete `validation/` files that are no longer needed, and remove test frames named `VAL …` by exact id only (never by name filter — a name filter once hit real frames).
5. **Git:** `figma-link/` is untracked. Decide with the user before committing.

## Rules for any agent working here
- Work only inside `figma-link/`. Do not change the SAP folders.
- No API key, no MCP, no network calls from the plugin (manifest `allowedDomains: none`).
- Never use `figma.closePlugin`, `showUI`, `ui`, `clientStorage` from agent ops (blocked).
- Before deleting anything in the user's Figma file: list the exact ids, delete by id only, check the result.
- After any code change: `node --check plugin/code.js`, `node --test test/*.test.js`, then ask the user to **reopen** the plugin in Figma (the plugin loads code only when opened).
- Tell the user plainly what was tested in Figma and what was not.

## Codex copy
A copy for separate work by Codex: `~/figma-link-codex` (manifest id changed to `figma-link-codex-dev`). Use its own home folder: `FIGLINK_HOME=$HOME/.figlink-codex`. Use a different plugin id so both can be installed.

## Quick commands
```bash
cd figma-link
node bin/figlink.js start            # or: install (auto-start at login)
node bin/figlink.js status
node bin/figlink.js library
npm test
```
