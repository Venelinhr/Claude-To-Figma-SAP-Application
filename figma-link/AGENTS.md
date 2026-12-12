# Figma Link — guide for AI agents (Claude Code, Codex, any shell agent)

You can build and edit in Figma by running the `figlink` command in the shell. No API key, no MCP.
You plan and reason; the "Figma Link" plugin (open in the user's Figma file) executes.

## 1. Check first (always)
```bash
figlink status
```
- `ON · Plugin connected` → go.
- `OFF` → tell the user: run `figlink start` in Terminal (or once: `figlink install`). Do not try to run it yourself unless the user asks.
- `NOT PAIRED` or `Plugin NOT connected` → tell the user to open the **Figma Link** plugin in the file (light must be green).
Exit codes: 0 ok · 1 job failed · 2 usage · 3 bridge OFF · 4 plugin not connected · 5 timeout.

## 2. Run ops (the safe, main way)
Write a JSON array of ops to a file (or stdin) and run it. One batch = one round trip; put many ops in it.
```bash
figlink run ops.json            # or:  echo '[...]' | figlink run -
```
Output is JSON: `{ok, results:[...one per op], errors:[{at,op,error}], ms}`. Read `results[i].id` to get node ids. On error the batch stops at the failing op (use `"continueOnError": true` with `{"ops":[...],"continueOnError":true}` to go on). Nodes created before the error stay in Figma: delete them or continue from them.

### Ops
| op | fields | result |
|---|---|---|
| `create` | `type` FRAME/TEXT/RECTANGLE/ELLIPSE/LINE/POLYGON/STAR/COMPONENT/SECTION/VECTOR, `parent`, `props`, `as` | `{id,name,type}` |
| `set` | `id`, `props` | `{id}` |
| `get` | `id`, `props` (array or `"all"`), `depth` (children levels) | the properties |
| `find` | `within`, `page`, `type`, `name`, `nameContains`, `limit`, `as` | list of `{id,name,type}` |
| `instance` | `key` (component or set key) or `id`, `parent`, `properties` (component props), `props`, `as` | `{id,...}` |
| `call` | `id` (node, `"$ref"` or `"figma"` / `"figma.variables"` / `"figma.root"`…), `method`, `args`, `as` | return value |
| `bindVariable` | `id`, `field`, `variable` (name or `VariableID:…`), `index` for fills | |
| `each` | `over` (`"$list"`, array or number), `as`, `do:[ops]` | |
| `export` | `id`, `scale`, `format` PNG/JPG/SVG/PDF | `{base64,bytes,width,height}` — prefer `figlink export` |
| `show` | `id` — select + zoom to it | |
| `delete` | `id` | |

### References and values
- `"as":"card"` names a result; use `"$card"` later. Without `as`, op number N is `"$N"` (top level only). `"$card.id"` reads a property.
- `"@12:34"` = the node with that id (in `parent`, `args`, `props`). In `id`/`parent` fields a bare `"12:34"` also works.
- A text that starts with `$` must be written `"$$5.99"` (becomes `$5.99`).
- Colors: `"#rrggbb"`, `"#rgb"`, `"#rrggbbaa"` in `fills`/`strokes` (array of strings or paint objects). No raw RGB 0–255.
- `props` are Plugin API properties: `name, x, y, width, height, layoutMode, itemSpacing, padding (sets all 4 sides), paddingLeft…, primaryAxisAlignItems, counterAxisAlignItems, layoutSizingHorizontal/Vertical (HUG|FILL|FIXED), cornerRadius, fills, strokes, strokeWeight, opacity, characters, fontSize, fontName {family,style}, textAutoResize…`.
- Order is handled for you: `fontName`/`layoutMode` first, `layoutSizing*` last (needs the parent). Fonts are loaded automatically for text.
- Set `layoutSizingHorizontal/Vertical` on purpose for every auto-layout child: HUG, FILL or FIXED.

### Example — a card
```json
[
  {"op":"create","type":"FRAME","as":"card","props":{"name":"Login card","layoutMode":"VERTICAL","itemSpacing":16,"padding":24,"width":360,"fills":["#ffffff"],"cornerRadius":12,"layoutSizingVertical":"HUG"}},
  {"op":"create","type":"TEXT","parent":"$card","props":{"characters":"Sign in","fontSize":24,"fontName":{"family":"Inter","style":"Bold"}}},
  {"op":"create","type":"FRAME","as":"btn","parent":"$card","props":{"name":"Button","layoutMode":"HORIZONTAL","padding":12,"fills":["#0070f2"],"cornerRadius":8,"layoutSizingHorizontal":"FILL","primaryAxisAlignItems":"CENTER"}},
  {"op":"create","type":"TEXT","parent":"$btn","props":{"characters":"Continue","fontSize":14,"fills":["#ffffff"]}},
  {"op":"show","id":"$card"}
]
```

### Use library colours, numbers and fonts (variables)
Bring one library variable into the file by name, then bind it:
```json
[{"op":"importVariable","library":"SAP Web UI Kit","name":"Indication/sapIndicationColor_1","as":"ind"},
 {"op":"bindVariable","id":"$rect","field":"fills","variable":"Indication/sapIndicationColor_1"}]
```
- Use `figlink library` only for components. Variable names come from the library file; if a name is not found, the batch says so.
- Import once per name. The plugin keeps the list of library variables for one run.

### Use the wired library (kit components)
The user wires components in the plugin (**+ from selection** or **Add link**). Then refer to them by **name**, not by key:
```bash
figlink library          # lists wired component names
```
```json
[{"op":"instance","library":"SAP Horizon","name":"Button / Primary","as":"btn","parent":"$screen","props":{"layoutSizingHorizontal":"FILL"}}]
```
- The name must match exactly. If it is missing, the batch fails with a message: add it in the plugin, then retry.
- With several libraries wired, add `"library":"<library name>"` to the op. Without it, a name that exists in two libraries fails on purpose.
- `figlink library` prints each component with its library name.
- Never invent names or keys. Use only what `figlink library` prints.
- Set text inside an instance with `"properties"` (component properties) when the component has them.

## 3. Check your work
```bash
figlink export 12:34 --scale 2 --out /tmp/card.png     # then look at the PNG
echo '[{"op":"get","id":"12:34","props":"all","depth":2}]' | figlink run -
```
Read back and compare with the request. Fix with `set`. Keep fix rounds small.

## 4. Script mode (only if `figlink status` says "script mode OK")
`figlink script file.js` runs JavaScript like the Figma MCP `use_figma`. The code is async; `figma` is a proxy. Rules:
- **`await` every read and every call**: `const w = await node.width; const kids = await node.children;`
- Writes may be un-awaited: `node.name = 'X'` (errors surface when the script ends).
- Pass nodes as arguments freely; do not pass an un-awaited property.
- `return` a value (JSON); `console.log` is returned in `logs`.
```js
const f = await figma.createFrame(); f.name = 'Box'; f.resize(200, 100);
await figma.currentPage.appendChild(f);
return { id: await f.id };
```
If script mode is not OK, use ops. Never call `figma.closePlugin`, `figma.showUI`, `figma.ui`, `figma.clientStorage` (blocked).

## 5. Rules
- Never put secrets in ops. The bridge listens on 127.0.0.1 only.
- Do not edit `~/.figlink/*` files. Do not start/stop the bridge unless the user asks.
- Jobs time out after 120 s (`--timeout`). Split very large builds into several batches.
- Say to the user what you built and give the node id(s). Say if something failed.
