---
description: Build or edit in Figma through the figlink bridge (no MCP, no API key)
---
Use the Figma Link bridge to do this in Figma: $ARGUMENTS

First read `figma-link/AGENTS.md` (or run `figlink help --agent`). Then:
1. `figlink status` — stop and tell me if it is OFF or the plugin is not connected.
2. Plan the structure briefly, write ops JSON, run `figlink run`.
3. Check with `figlink export <id>` and fix. At most 2 fix rounds.
4. Tell me the node id(s) and what you built.
