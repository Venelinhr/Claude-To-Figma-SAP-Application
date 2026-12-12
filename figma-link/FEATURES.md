# Features

## JavaScript code (script mode)

**What it is:** Claude sends a short JavaScript program. The Figma Link plugin runs it inside the open Figma file. It can create, change and read anything in the file.

**How it looks:**
```js
const box = await figma.createFrame();
box.name = "Test box";
await box.resize(200, 100);
await figma.currentPage.appendChild(box);
```

**When it works:** Only when `figlink status` shows `script mode OK` (the plugin can run code).

**Two ways to send work:**
| Mode | Input | When to use |
|---|---|---|
| Script mode | JavaScript (`figlink script file.js`) | Flexible: loops, logic, many steps |
| Ops mode | JSON list of steps (`figlink run ops.json`) | Always works; simple steps |

**Rules:**
- Use `await` for every read and every call, for example `await node.children`.
- Blocked: `figma.closePlugin`, `figma.showUI`, `figma.ui`, `figma.clientStorage`.
- Output: `return` value and `console.log` lines come back to the caller.

**Status:** tested on a real Figma file. A 200 × 100 frame was created with this script.
