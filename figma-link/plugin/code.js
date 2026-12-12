// Figma Link — plugin main thread.
// Talks to the local figlink bridge (long-poll), runs JSON ops against the Plugin API,
// and forwards script jobs to the UI iframe (which may be allowed to eval).
// No eval here: Figma's main-thread sandbox forbids it.

var BASE_PORT = 41790;
var PORT_COUNT = 10;
var TOKEN_KEY = 'figlinkToken';
var DENY = { closePlugin: 1, showUI: 1, ui: 1, clientStorage: 1, __proto__: null };

// ───────────────────────────── helpers ─────────────────────────────
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
function withTimeout(p, ms, what) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error((what || 'operation') + ' timed out after ' + ms + 'ms')); }, ms);
    p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
  });
}
function isNode(v) { return v && typeof v === 'object' && typeof v.id === 'string' && typeof v.type === 'string' && ('removed' in v || typeof v.remove === 'function'); }
function brief(n) { return { id: n.id, name: n.name, type: n.type }; }

// ───────────────────────────── ops interpreter ─────────────────────────────
function hexToRgb(h) {
  var s = String(h).replace('#', '');
  if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  if (s.length === 4) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s)) throw new Error('bad color "' + h + '" (use #rgb or #rrggbb)');
  var c = { r: parseInt(s.slice(0, 2), 16) / 255, g: parseInt(s.slice(2, 4), 16) / 255, b: parseInt(s.slice(4, 6), 16) / 255 };
  return { color: c, opacity: s.length === 8 ? parseInt(s.slice(6, 8), 16) / 255 : 1 };
}
function normPaint(p) {
  if (typeof p === 'string') { var c = hexToRgb(p); var o = { type: 'SOLID', color: c.color }; if (c.opacity !== 1) o.opacity = c.opacity; return o; }
  if (p && p.type === 'SOLID' && typeof p.color === 'string') { var c2 = hexToRgb(p.color); var o2 = { type: 'SOLID', color: c2.color }; o2.opacity = p.opacity != null ? p.opacity : c2.opacity; if (p.visible === false) o2.visible = false; return o2; }
  return p;
}
function normPaints(v) { if (v == null) return []; return (Array.isArray(v) ? v : [v]).map(normPaint); }

// Resolve "$name", "$3", "$item.name" and "@12:34" inside any value.
async function resolveValue(v, ctx) {
  if (typeof v === 'string') {
    if (/^@I?\d+:\d+(;\d+:\d+)*$/.test(v)) return getNode(v.slice(1)); // "@12:34" = node by id
    if (v.indexOf('$$') === 0) return v.slice(1); // "$$5" = the literal text "$5"
    var m = /^\$([A-Za-z_][\w]*|\d+)((?:\.[\w]+)*)$/.exec(v);
    if (m) {
      if (!(m[1] in ctx.vars)) throw new Error('unknown reference ' + v + ' (for a literal text that starts with $, write $$)');
      var cur = ctx.vars[m[1]];
      var parts = m[2] ? m[2].slice(1).split('.') : [];
      for (var i = 0; i < parts.length; i++) { if (cur == null) throw new Error('reference ' + v + ' is empty at ' + parts[i]); cur = cur[parts[i]]; }
      return cur;
    }
    return v;
  }
  if (Array.isArray(v)) { var out = []; for (var j = 0; j < v.length; j++) out.push(await resolveValue(v[j], ctx)); return out; }
  if (v && typeof v === 'object' && !isNode(v)) {
    if (v.$node) return getNode(v.$node);
    var o = {}; for (var k in v) o[k] = await resolveValue(v[k], ctx); return o;
  }
  return v;
}
async function getNode(id) {
  var n = await figma.getNodeByIdAsync(String(id));
  if (!n) throw new Error('node not found: ' + id);
  return n;
}
async function resolveTarget(t, ctx) {
  if (t == null) throw new Error('missing target (id, "$ref" or "figma")');
  if (typeof t !== 'string') return t;
  if (t.charAt(0) === '$') return resolveValue(t, ctx);
  if (t === 'figma' || t.indexOf('figma.') === 0) {
    var cur = figma, parts = t.split('.').slice(1);
    for (var i = 0; i < parts.length; i++) { if (DENY[parts[i]]) throw new Error('"' + parts[i] + '" is not allowed'); cur = cur[parts[i]]; if (cur == null) throw new Error('no such path: ' + t); }
    return cur;
  }
  return getNode(t.charAt(0) === '@' ? t.slice(1) : t);
}

var LAST_KEYS = { layoutSizingHorizontal: 1, layoutSizingVertical: 1, layoutPositioning: 1, layoutGrow: 1, layoutAlign: 1 };
var FIRST_KEYS = ['fontName', 'layoutMode', 'layoutWrap'];
var TEXT_KEYS = { characters: 1, fontSize: 1, fontName: 1, lineHeight: 1, letterSpacing: 1, textCase: 1, textDecoration: 1, textAlignHorizontal: 1, textAlignVertical: 1, textAutoResize: 1, paragraphSpacing: 1, leadingTrim: 1, textStyleId: 1 };

async function loadFontsFor(node, props) {
  if (node.type !== 'TEXT') return;
  var touches = false;
  for (var k in props) if (TEXT_KEYS[k]) touches = true;
  if (!touches) return;
  if (props.fontName) await figma.loadFontAsync(props.fontName);
  if (node.fontName !== figma.mixed) await figma.loadFontAsync(node.fontName);
  else { var segs = node.getRangeAllFontNames(0, node.characters.length); for (var i = 0; i < segs.length; i++) await figma.loadFontAsync(segs[i]); }
}

async function applyProps(node, props, ctx) {
  props = await resolveValue(props || {}, ctx);
  var keys = Object.keys(props);
  var first = FIRST_KEYS.filter(function (k) { return k in props; });
  var last = keys.filter(function (k) { return LAST_KEYS[k]; });
  var mid = keys.filter(function (k) { return first.indexOf(k) < 0 && !LAST_KEYS[k]; });
  await loadFontsFor(node, props);
  var order = first.concat(mid, last);
  var sizeDone = false;
  for (var i = 0; i < order.length; i++) {
    var k = order[i], v = props[k];
    if (k === 'width' || k === 'height') {
      if (sizeDone) continue; sizeDone = true;
      if (typeof node.resize !== 'function') throw new Error(node.type + ' cannot be resized');
      node.resize(props.width != null ? props.width : node.width, props.height != null ? props.height : node.height);
    } else if (k === 'padding') {
      node.paddingTop = node.paddingRight = node.paddingBottom = node.paddingLeft = v; // always all four sides
    } else if (k === 'fills' || k === 'strokes') {
      node[k] = normPaints(v);
    } else if (k === 'strokeWeight' || k === 'strokeAlign') {
      node[k] = v;
    } else if (k === 'effects' && Array.isArray(v)) {
      node.effects = v.map(function (e) { if (e && typeof e.color === 'string') { var c = hexToRgb(e.color); return Object.assign({}, e, { color: Object.assign({}, c.color, { a: e.opacity != null ? e.opacity : c.opacity }) }); } return e; });
    } else if (k === 'fontName' || k === 'characters' || k === 'fontSize') {
      node[k] = v;
    } else {
      if (DENY[k]) throw new Error('property "' + k + '" is not allowed');
      node[k] = v;
    }
  }
}

var CREATE = { FRAME: 'createFrame', TEXT: 'createText', RECTANGLE: 'createRectangle', ELLIPSE: 'createEllipse', LINE: 'createLine', POLYGON: 'createPolygon', STAR: 'createStar', COMPONENT: 'createComponent', SECTION: 'createSection', VECTOR: 'createVector', SLICE: 'createSlice', GROUP: null };

function ser(v, depth) {
  depth = depth == null ? 5 : depth;
  if (v === figma.mixed) return 'MIXED';
  if (v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (isNode(v)) return brief(v);
  if (Array.isArray(v)) return depth <= 0 ? '[…]' : v.map(function (x) { return ser(x, depth - 1); });
  if (typeof v === 'function') return '[function]';
  if (v instanceof Uint8Array) return { bytes: v.length };
  if (typeof v === 'object') { if (depth <= 0) return '{…}'; var o = {}; for (var k in v) { try { o[k] = ser(v[k], depth - 1); } catch (e) { o[k] = '[unreadable]'; } } return o; }
  return String(v);
}

var BASIC = ['id', 'name', 'type', 'x', 'y', 'width', 'height'];
async function readNode(n, props, depth) {
  var list = props === 'all' || !props ? BASIC.concat(n.type === 'TEXT' ? ['characters', 'fontSize', 'fontName'] : [], 'layoutMode' in n ? ['layoutMode', 'itemSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'primaryAxisSizingMode', 'counterAxisSizingMode'] : [], 'fills' in n ? ['fills'] : [], 'layoutSizingHorizontal' in n ? ['layoutSizingHorizontal', 'layoutSizingVertical'] : [], n.type === 'INSTANCE' ? ['componentProperties'] : []) : props;
  var o = {};
  for (var i = 0; i < list.length; i++) { try { o[list[i]] = ser(n[list[i]]); } catch (e) { o[list[i]] = '[unreadable]'; } }
  if (n.type === 'INSTANCE' && (props === 'all' || !props)) { try { var mc = await n.getMainComponentAsync(); if (mc) o.mainComponent = { id: mc.id, name: mc.name, key: mc.key }; } catch (e) { /* ignore */ } }
  if (depth > 0 && 'children' in n) { o.children = []; for (var j = 0; j < n.children.length; j++) o.children.push(await readNode(n.children[j], props, depth - 1)); }
  else if ('children' in n) o.childCount = n.children.length;
  return o;
}

async function loadVariable(ref) {
  if (typeof ref !== 'string') return ref;
  if (IMPORTED[ref]) { var iv = await figma.variables.getVariableByIdAsync(IMPORTED[ref]); if (iv) return iv; }
  if (ref.indexOf('VariableID:') === 0) { var v = await figma.variables.getVariableByIdAsync(ref); if (v) return v; }
  var all = await figma.variables.getLocalVariablesAsync();
  var hit = all.filter(function (x) { return x.name === ref; })[0];
  if (!hit) throw new Error('variable not found: ' + ref);
  return hit;
}

function toB64(bytes) { return figma.base64Encode(bytes); }

var OPS = {
  async create(op, ctx) {
    var T = String(op.type || '').toUpperCase();
    if (!(T in CREATE)) throw new Error('create: unknown type ' + op.type + ' (use ' + Object.keys(CREATE).join(', ') + ')');
    var node = T === 'GROUP' ? null : figma[CREATE[T]]();
    if (T === 'GROUP') throw new Error('create GROUP: use {"op":"call","id":"figma","method":"group","args":[["@id1","@id2"],"@parent"]}');
    var parent = op.parent != null ? await resolveTarget(op.parent, ctx) : null;
    if (parent) parent.appendChild(node);
    try { await applyProps(node, op.props, ctx); } catch (e) { node.remove(); throw e; }
    return { node: node, out: brief(node) };
  },
  async set(op, ctx) {
    var node = await resolveTarget(op.id, ctx);
    await applyProps(node, op.props, ctx);
    return { node: node, out: { id: node.id } };
  },
  async get(op, ctx) {
    var node = await resolveTarget(op.id, ctx);
    return { node: node, out: await readNode(node, op.props, op.depth || 0) };
  },
  async find(op, ctx) {
    if (op.page) { var pg = figma.root.children.filter(function (p) { return p.name === op.page; })[0]; if (!pg) throw new Error('page not found: ' + op.page); await figma.setCurrentPageAsync(pg); }
    var within = op.within ? await resolveTarget(op.within, ctx) : figma.currentPage;
    var list = within.findAll(function (n) {
      if (op.type && n.type !== String(op.type).toUpperCase()) return false;
      if (op.name != null && n.name !== op.name) return false;
      if (op.nameContains != null && n.name.toLowerCase().indexOf(String(op.nameContains).toLowerCase()) < 0) return false;
      return true;
    });
    if (op.limit) list = list.slice(0, op.limit);
    return { node: list, out: list.map(brief) };
  },
  async call(op, ctx) {
    var target = await resolveTarget(op.id != null ? op.id : op.target, ctx);
    var method = String(op.method || '');
    if (!method || DENY[method]) throw new Error('method "' + method + '" is not allowed');
    if (typeof target[method] !== 'function') throw new Error('no method ' + method + ' on ' + (target.type || 'target'));
    var args = await resolveValue(op.args || [], ctx);
    var r = await target[method].apply(target, args);
    return { node: r, out: ser(r) };
  },
  async instance(op, ctx) {
    var comp;
    if (op.name) {
      // strict: the name must match exactly one wired library entry
      var hits = LIBRARY.items.filter(function (i) { return i.name === op.name && (!op.library || i.lib === op.library); });
      if (hits.length === 0) throw new Error('library: no wired component named "' + op.name + '"' + (op.library ? ' in library "' + op.library + '"' : '') + '. Add it in the plugin (+ or link), or see: figlink library');
      if (hits.length > 1) throw new Error('library: "' + op.name + '" is wired in more than one library (' + hits.map(function (x) { return x.lib; }).join(', ') + '). Add "library" to the op to choose one.');
      comp = await figma.importComponentByKeyAsync(hits[0].key);
    } else if (op.key) {
      try { comp = await figma.importComponentByKeyAsync(op.key); }
      catch (e) { var set = await figma.importComponentSetByKeyAsync(op.key); comp = set.defaultVariant; }
    } else { comp = await resolveTarget(op.id, ctx); if (comp.type === 'COMPONENT_SET') comp = comp.defaultVariant; }
    var inst = comp.createInstance();
    var parent = op.parent != null ? await resolveTarget(op.parent, ctx) : null;
    if (parent) parent.appendChild(inst);
    if (op.properties) inst.setProperties(await resolveValue(op.properties, ctx));
    await applyProps(inst, op.props, ctx);
    return { node: inst, out: brief(inst) };
  },
  async delete(op, ctx) {
    var node = await resolveTarget(op.id, ctx); var id = node.id; node.remove(); return { node: null, out: { deleted: id } };
  },
  async show(op, ctx) {
    var node = await resolveTarget(op.id, ctx);
    var p = node; while (p && p.type !== 'PAGE') p = p.parent;
    if (p && p !== figma.currentPage) await figma.setCurrentPageAsync(p);
    figma.currentPage.selection = [node];
    figma.viewport.scrollAndZoomIntoView([node]);
    return { node: node, out: { id: node.id } };
  },
  async export(op, ctx) {
    var node = await resolveTarget(op.id, ctx);
    var fmt = String(op.format || 'PNG').toUpperCase();
    var settings = fmt === 'SVG' || fmt === 'PDF' ? { format: fmt } : { format: fmt, constraint: { type: 'SCALE', value: op.scale || 2 } };
    var bytes = await node.exportAsync(settings);
    return { node: null, out: { id: node.id, format: fmt, bytes: bytes.length, width: node.width, height: node.height, base64: toB64(bytes) } };
  },
  async bindVariable(op, ctx) {
    var node = await resolveTarget(op.id, ctx);
    var variable = await loadVariable(await resolveValue(op.variable, ctx));
    if (op.field === 'fills' || op.field === 'strokes') {
      var paints = (node[op.field] || []).slice(); var idx = op.index || 0;
      if (!paints[idx]) paints[idx] = { type: 'SOLID', color: { r: 0, g: 0, b: 0 } };
      paints[idx] = figma.variables.setBoundVariableForPaint(paints[idx], 'color', variable);
      node[op.field] = paints;
    } else node.setBoundVariable(op.field, variable);
    return { node: node, out: { id: node.id, bound: op.field, variable: variable.name } };
  },
  // listVariables: search the library variables (type COLOR | FLOAT | STRING | BOOLEAN, nameContains, library).
  async listVariables(op, ctx) {
    await buildVarIndex();
    var hits = LIB_VAR_INDEX.filter(function (x) {
      if (op.type && x.type !== String(op.type).toUpperCase()) return false;
      if (op.library && x.lib !== op.library) return false;
      if (op.nameContains && x.name.toLowerCase().indexOf(String(op.nameContains).toLowerCase()) < 0) return false;
      return true;
    });
    var counts = {}; LIB_VAR_INDEX.forEach(function (x) { counts[x.type] = (counts[x.type] || 0) + 1; });
    return { node: null, out: { totalByType: counts, matches: hits.length, items: hits.slice(0, op.limit || 20).map(function (x) { return { library: x.lib, collection: x.collection, name: x.name, type: x.type }; }) } };
  },
  // importVariable: bring ONE library variable into this file by name (colour, number, font, ...), then use it with bindVariable.
  async importVariable(op, ctx) {
    var want = String(op.name || '');
    if (!want) throw new Error('importVariable: "name" is required');
    await buildVarIndex();
    var hits = LIB_VAR_INDEX.filter(function (x) { return x.name === want && (!op.library || x.lib === op.library); });
    if (hits.length === 0) throw new Error('importVariable: no library variable named "' + want + '"' + (op.library ? ' in "' + op.library + '"' : ''));
    if (hits.length > 1 && !op.library) throw new Error('importVariable: "' + want + '" exists in ' + hits.map(function (x) { return x.lib; }).join(', ') + '. Add "library" to choose.');
    var got = await figma.variables.importVariableByKeyAsync(hits[0].key);
    IMPORTED[got.name] = got.id;
    return { node: got, out: { id: got.id, name: got.name, library: hits[0].lib, collection: hits[0].collection } };
  },
  async each(op, ctx, run) {
    var over = await resolveValue(op.over, ctx);
    if (typeof over === 'number') { var a = []; for (var n = 0; n < over; n++) a.push(n); over = a; }
    if (!Array.isArray(over)) throw new Error('each: "over" must be an array, a $ref to a list, or a number');
    var name = op.as || 'item', outs = [];
    for (var i = 0; i < over.length; i++) {
      ctx.vars[name] = over[i]; ctx.vars[name + 'Index'] = i;
      outs.push(await run(op.do || [], ctx, 'each[' + i + ']'));
    }
    return { node: null, out: { iterations: over.length, results: outs } };
  },
};

// Runs a list of ops in order. Stops at the first error unless continueOnError.
async function runList(ops, ctx, path, cfg) {
  var results = [];
  for (var i = 0; i < ops.length; i++) {
    if (cfg.shouldStop && cfg.shouldStop()) throw new Error('canceled');
    var op = ops[i], label = path + (path ? '.' : '') + i;
    try {
      var fn = op && OPS[op.op];
      if (!fn) throw new Error('unknown op "' + (op && op.op) + '" (ops: ' + Object.keys(OPS).join(', ') + ')');
      var r = await fn(op, ctx, function (sub, c, p) { return runList(sub, c, label + '.' + p, cfg); });
      if (ctx.top === ops) { ctx.vars[String(i)] = r.node; }
      if (op.as) ctx.vars[op.as] = r.node;
      results.push(r.out);
    } catch (e) {
      var msg = String(e && e.message ? e.message : e);
      ctx.errors.push({ at: label, op: op && op.op, error: msg });
      if (!cfg.continueOnError) throw Object.assign(new Error(msg), { handled: true });
      results.push({ error: msg });
    }
  }
  return results;
}
async function runOps(ops, cfg) {
  cfg = cfg || {};
  var t0 = Date.now();
  var ctx = { vars: {}, errors: [], top: ops };
  var results = [];
  try { results = await runList(ops, ctx, '', cfg); }
  catch (e) { if (!e.handled) ctx.errors.push({ at: '?', error: String(e && e.message ? e.message : e) }); }
  try { figma.commitUndo(); } catch (e) { /* ignore */ }
  return { ok: ctx.errors.length === 0, results: results, errors: ctx.errors, ms: Date.now() - t0 };
}

// ───────────────────────────── RPC for the script layer ─────────────────────────────
var handles = new Map(); var handleSeq = 0;
function handleFor(obj) { var id = 'h' + (++handleSeq); handles.set(id, obj); return id; }
function rpcDecode(v) {
  if (v && typeof v === 'object') {
    if (v.__h) { if (v.__h === 'figma') return figma; if (!handles.has(v.__h)) throw new Error('stale handle ' + v.__h); return handles.get(v.__h); }
    if (v.__mixed) return figma.mixed;
    if (Array.isArray(v)) return v.map(rpcDecode);
    var o = {}; for (var k in v) o[k] = rpcDecode(v[k]); return o;
  }
  return v;
}
function rpcEncode(v, depth) {
  depth = depth == null ? 6 : depth;
  if (v === figma.mixed) return { __mixed: true };
  if (v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (v instanceof Uint8Array) return { __bytes: toB64(v) };
  if (Array.isArray(v)) return v.map(function (x) { return rpcEncode(x, depth - 1); });
  if (typeof v === 'function') return { __h: handleFor(v) };
  if (typeof v === 'object') {
    var proto = Object.getPrototypeOf(v);
    if (isNode(v) || (proto !== Object.prototype && proto !== null) || depth <= 0) return { __h: handleFor(v) };
    var o = {}; for (var k in v) o[k] = rpcEncode(v[k], depth - 1); return o;
  }
  return String(v);
}
async function rpc(m) {
  var base = m.ref === 'figma' ? figma : handles.get(m.ref);
  if (base == null) throw new Error('stale handle ' + m.ref);
  var path = m.path || [];
  for (var i = 0; i < path.length; i++) if (DENY[path[i]]) throw new Error('"' + path[i] + '" is not allowed');
  if (m.op === 'get') { var cur = base; for (var a = 0; a < path.length; a++) { cur = cur[path[a]]; } return rpcEncode(cur); }
  if (m.op === 'set') { var t = base; for (var b = 0; b < path.length - 1; b++) t = t[path[b]]; t[path[path.length - 1]] = rpcDecode(m.value); return null; }
  if (m.op === 'call') {
    var parent = base; for (var c = 0; c < path.length - 1; c++) parent = parent[path[c]];
    var name = path.length ? path[path.length - 1] : null;
    var fn = name ? parent[name] : parent;
    if (typeof fn !== 'function') throw new Error(String(name) + ' is not a function');
    var r = await fn.apply(name ? parent : undefined, rpcDecode(m.args || []));
    return rpcEncode(r);
  }
  throw new Error('bad rpc op ' + m.op);
}

// ───────────────────────────── wired library ─────────────────────────────
// Entries: {name, key, type}. Stored per user in clientStorage; pushed to the bridge so agents can read names.
var LIBRARY = { items: [] };
var AUTO = { on: false, tag: 'default' };
var LOAD = { stop: false };
var LIB_VAR_INDEX = null; // cache of library variables for this run
var IMPORTED = {};
async function buildVarIndex() {
  if (LIB_VAR_INDEX) return;
  LIB_VAR_INDEX = [];
  var cols = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
  for (var c = 0; c < cols.length; c++) {
    var list = await figma.teamLibrary.getVariablesInLibraryCollectionAsync(cols[c].key);
    for (var v = 0; v < list.length; v++) LIB_VAR_INDEX.push({ lib: cols[c].libraryName, collection: cols[c].name, name: list[v].name, key: list[v].key, type: list[v].resolvedType });
  }
} // name -> variable id, for variables imported from a library
var AUTO_KEY = 'figlinkAuto';
var LIB_KEY = 'figlinkLibrary';
async function libLoad() {
  try { var v = await figma.clientStorage.getAsync(LIB_KEY); if (v && Array.isArray(v.items)) LIBRARY = v; } catch (e) { /* keep empty */ }
}
async function libSave() {
  try { await figma.clientStorage.setAsync(LIB_KEY, LIBRARY); } catch (e) { /* ignore */ }
  if (S.token && S.port) api('/library', { method: 'POST', body: { items: LIBRARY.items } }).catch(function () {});
}
async function libAddNode(node, tag) {
  var lib = String(tag || 'default').trim() || 'default';
  var comp = null;
  if (node.type === 'INSTANCE') comp = await node.getMainComponentAsync();
  else if (node.type === 'COMPONENT') comp = node;
  else if (node.type === 'COMPONENT_SET') comp = node.defaultVariant;
  if (!comp) throw new Error('Selected: ' + node.type + ' "' + node.name + '". Select an INSTANCE of the library component (or the component itself), then click +.');
  if (!comp.key) throw new Error('This component has no key. Select an instance of a library component.');
  if (comp.remote === false) throw new Error('"' + comp.name + '" is LOCAL to this file. Only library components can be wired. Enable the library in Assets and use an instance of it.');
  var name = comp.name;
  var setParent = comp.parent;
  if (setParent && setParent.type === 'COMPONENT_SET') name = setParent.name + ' / ' + comp.name; // variant names repeat across sets
  if (LIBRARY.items.some(function (i) { return i.key === comp.key; })) return name + ' (already wired)';
  var same = LIBRARY.items.filter(function (i) { return i.name === name && i.lib === lib; }).length;
  if (same) throw new Error('a different component is already wired as "' + name + '" in library "' + lib + '". Remove it first.');
  LIBRARY.items.push({ lib: lib, name: name, key: comp.key, type: comp.type });
  return name;
}
async function libAddLink(url, tag) {
  var m = /node-id=([0-9]+)[-:]([0-9]+)/.exec(String(url || ''));
  if (!m) throw new Error('paste a Figma link that has node-id=… (copy link to the component instance)');
  var node = await figma.getNodeByIdAsync(m[1] + ':' + m[2]);
  if (!node) throw new Error('that node is not in this file. Paste a link to an instance that is in this file.');
  return await libAddNode(node, tag);
}

// ───────────────────────────── connection state ─────────────────────────────
var S = { state: 'off', port: null, health: null, token: null, job: null, pairStep: null, error: null, restartFail: false, log: [], library: LIBRARY };
var restartFrom = null, restartDeadline = 0, cancelled = false, uiEval = false;
var pendingScript = null;

function pushState() {
  figma.ui.postMessage({ type: 'state', state: S.state, port: S.port, health: S.health, job: S.job, pairStep: S.pairStep, error: S.error, restartFail: S.restartFail, log: S.log, library: LIBRARY.items, auto: AUTO.on, autoTag: AUTO.tag, loading: !!S.loading });
}
function setState(s) { if (S.state !== s) { S.state = s; } pushState(); }

async function api(path, opts, timeoutMs) {
  opts = opts || {};
  var headers = { 'Content-Type': 'application/json' };
  if (S.token) headers.Authorization = 'Bearer ' + S.token;
  var p = fetch('http://localhost:' + S.port + path, { method: opts.method || 'GET', headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  var res = await withTimeout(p, timeoutMs || 5000, path);
  var text = '';
  if (res.status !== 204) text = await res.text();
  var json = null; try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
  return { status: res.status, json: json };
}
async function probe(port, ms) {
  try {
    var res = await withTimeout(fetch('http://localhost:' + port + '/health'), ms || 800, 'health');
    if (res.status !== 200) return null;
    var h = await res.json();
    return h && h.name === 'figlink' ? h : null;
  } catch (e) { return null; }
}
async function findBridge() {
  var ports = []; if (S.port) ports.push(S.port);
  for (var i = 0; i < PORT_COUNT; i++) if (ports.indexOf(BASE_PORT + i) < 0) ports.push(BASE_PORT + i);
  for (var j = 0; j < ports.length; j++) { var h = await probe(ports[j]); if (h) return { port: ports[j], health: h }; }
  return null;
}

async function healthLoop() {
  while (true) {
    try {
      var restarting = S.state === 'restarting';
      var b = await findBridge();
      if (b) {
        S.port = b.port; S.health = b.health;
        if (restarting) {
          if (b.health.pid !== restartFrom) { restarting = false; S.restartFail = false; } // new process is up
          else if (Date.now() > restartDeadline) { S.restartFail = true; S.port = null; S.health = null; setState('off'); await sleep(1000); continue; }
          else { pushState(); await sleep(1000); continue; }
        }
        if (S.token && !b.health.paired) { S.token = null; await figma.clientStorage.deleteAsync(TOKEN_KEY); }
        if (!S.token || !b.health.paired) setState('unpaired');
        else setState(S.job ? 'working' : 'on');
      } else {
        S.port = null; S.health = null;
        if (restarting && Date.now() <= restartDeadline) { pushState(); await sleep(1000); continue; }
        if (restarting) S.restartFail = true;
        setState('off');
      }
    } catch (e) { S.error = String(e && e.message || e); setState('off'); }
    await sleep(S.state === 'restarting' ? 1000 : 2000);
  }
}

function fileQuery() {
  return '?file=' + encodeURIComponent(String(figma.fileKey || figma.root.name)) + '&name=' + encodeURIComponent(figma.root.name) + '&page=' + encodeURIComponent(figma.currentPage.name) + '&eval=' + (uiEval ? '1' : '0');
}

var libPushed = false;
async function pollLoop() {
  while (true) {
    if (!libPushed && S.token && S.port) { libPushed = true; api('/library', { method: 'POST', body: { items: LIBRARY.items } }).catch(function () { libPushed = false; }); }
    if (!S.port || !S.token || S.state === 'off' || S.state === 'unpaired' || S.state === 'restarting') { await sleep(500); continue; }
    try {
      var r = await api('/job/next' + fileQuery(), null, 27000);
      if (r.status === 401) { S.token = null; await figma.clientStorage.deleteAsync(TOKEN_KEY); setState('unpaired'); continue; }
      if (r.status === 200 && r.json) await runJob(r.json);
    } catch (e) { await sleep(1000); }
  }
}

function logJob(job, ok, ms, err) {
  S.log.unshift({ t: Date.now(), kind: job.kind, agent: job.agent || 'cli', ok: ok, ms: ms, error: err || null });
  if (S.log.length > 10) S.log.pop();
}

async function runJob(job) {
  var t0 = Date.now();
  await libLoad(); // always use the saved library list (another open copy of the plugin may have changed it)
  cancelled = false;
  S.job = { id: job.id, kind: job.kind, ops: job.kind === 'ops' && job.payload && job.payload.ops ? job.payload.ops.length : null, agent: job.agent };
  setState('working');
  var watch = setInterval(function () { api('/job/status?id=' + encodeURIComponent(job.id)).then(function (r) { if (r.json && r.json.status === 'canceled') cancelled = true; }, function () {}); }, 1000);
  var body;
  try {
    if (job.kind === 'ops') {
      var res = await runOps(job.payload.ops || [], { continueOnError: !!job.payload.continueOnError, shouldStop: function () { return cancelled; } });
      body = { jobId: job.id, ok: res.ok, result: res, error: res.ok ? undefined : res.errors[0].error + (res.errors[0].at ? ' (op ' + res.errors[0].at + ')' : '') };
    } else if (job.kind === 'script') {
      var s = await runScript(job.id, job.payload.code || '', job.payload.timeoutMs || 110000);
      body = { jobId: job.id, ok: s.ok, result: { value: s.value, logs: s.logs }, error: s.ok ? undefined : s.error };
    } else if (job.kind === 'ping') {
      body = { jobId: job.id, ok: true, result: { file: figma.root.name, fileKey: figma.fileKey || null, page: figma.currentPage.name, pages: figma.root.children.length, selection: figma.currentPage.selection.map(brief), scriptMode: uiEval } };
    } else body = { jobId: job.id, ok: false, error: 'unknown job kind ' + job.kind };
  } catch (e) {
    body = { jobId: job.id, ok: false, error: String(e && e.message || e) };
  }
  clearInterval(watch);
  logJob(job, body.ok, Date.now() - t0, body.error);
  S.job = null; handles.clear();
  try { await api('/job/result', { method: 'POST', body: body }, 30000); } catch (e) { S.error = 'could not send result: ' + (e && e.message); }
  setState(S.port ? 'on' : 'off');
}

function runScript(jobId, code, timeoutMs) {
  if (!uiEval) return Promise.resolve({ ok: false, error: 'script mode is not available: the plugin window blocks eval. Use "figlink run" with ops.' });
  return withTimeout(new Promise(function (resolve) { pendingScript = { jobId: jobId, resolve: resolve }; figma.ui.postMessage({ type: 'script', jobId: jobId, code: code }); }), timeoutMs, 'script').catch(function (e) { pendingScript = null; return { ok: false, error: String(e.message) }; });
}

// ───────────────────────────── UI messages ─────────────────────────────
async function importVariables() {
      var cols = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
      var imported = 0, failed = 0, firstErr = null, total = 0;
      for (var ct = 0; ct < cols.length; ct++) total += (await figma.teamLibrary.getVariablesInLibraryCollectionAsync(cols[ct].key)).length;
      outer: for (var ci = 0; ci < cols.length; ci++) {
        var vars = await figma.teamLibrary.getVariablesInLibraryCollectionAsync(cols[ci].key);
        for (var vi = 0; vi < vars.length; vi++) {
          if (LOAD.stop) break outer;
          try { await figma.variables.importVariableByKeyAsync(vars[vi].key); imported++; }
          catch (e) { failed++; if (!firstErr) firstErr = String(e.message || e); }
          if ((imported + failed) % 20 === 0) { S.libMsg = 'Variables ' + (imported + failed) + ' of ' + total + '…'; pushState(); }
        }
      }
  S.libMsg = 'Variables: ' + imported + ' imported from ' + cols.length + ' libraries' + (failed ? ' (' + failed + ' failed: ' + firstErr + ')' : '') + '.';
  return S.libMsg;
}

async function scanPage(tagRaw) {
      var all = await figma.currentPage.findAllWithCriteria({ types: ['INSTANCE'] });
      var seen = {}, added = 0, skipped = 0, retagged = 0;
      for (var i = 0; i < all.length; i++) {
        if (LOAD.stop) break;
        if (i % 500 === 0) { S.libMsg = 'Scanning ' + i + ' of ' + all.length + ' instances…'; pushState(); }
        var mc = await all[i].getMainComponentAsync();
        if (!mc || !mc.remote || !mc.key || seen[mc.key]) continue;
        seen[mc.key] = 1;
        var par = mc.parent;
        var nm = (par && par.type === 'COMPONENT_SET' ? par.name + ' / ' : '') + mc.name;
        var tagNow = String(tagRaw || 'default').trim() || 'default';
        var existing = LIBRARY.items.filter(function (x) { return x.key === mc.key; })[0];
        if (existing) { skipped++; continue; } // never rename existing items automatically
        if (LIBRARY.items.some(function (x) { return x.name === nm && x.lib === tagNow; })) { skipped++; continue; }
        LIBRARY.items.push({ lib: tagNow, name: nm, key: mc.key, type: mc.type }); added++;
      }
      await libSave();
      S.libMsg = 'Scanned ' + all.length + ' instances on this page: added ' + added + ', renamed to library ' + (String(tagRaw || '').trim() || 'default') + ': ' + retagged + ', already wired: ' + skipped + '.';
  return S.libMsg;
}

async function onUi(m) {
  try {
    if (m.type === 'ready') { pushState(); return; }
    if (m.type === 'caps') { uiEval = !!m.eval; return; }
    if (m.type === 'script-done') { if (pendingScript && pendingScript.jobId === m.jobId) { var p = pendingScript; pendingScript = null; p.resolve(m); } return; }
    if (m.type === 'rpc') {
      try { var value = await rpc(m); figma.ui.postMessage({ type: 'rpc-result', id: m.id, ok: true, value: value }); }
      catch (e) { figma.ui.postMessage({ type: 'rpc-result', id: m.id, ok: false, error: String(e && e.message || e) }); }
      return;
    }
    if (m.type === 'connect') {
      if (!S.port) return;
      var r = await api('/pair', { method: 'POST', body: {} });
      S.pairStep = r.json && r.json.need === 'code' ? 'code' : null; S.error = null; pushState(); return;
    }
    if (m.type === 'code') {
      var r2 = await api('/pair', { method: 'POST', body: { code: String(m.code || '').trim() } });
      if (r2.status === 200 && r2.json && r2.json.token) { S.token = r2.json.token; await figma.clientStorage.setAsync(TOKEN_KEY, S.token); S.pairStep = null; S.error = null; setState('on'); }
      else { S.error = (r2.json && r2.json.error) || 'pairing failed'; if (r2.status === 429 || /expired/.test(S.error)) S.pairStep = null; pushState(); }
      return;
    }
    if (m.type === 'disconnect') { S.token = null; S.pairStep = null; await figma.clientStorage.deleteAsync(TOKEN_KEY); setState('unpaired'); return; }
    if (m.type === 'stop-job') { cancelled = true; if (S.job) await api('/job/cancel', { method: 'POST', body: { jobId: S.job.id } }).catch(function () {}); return; }
    if (m.type === 'restart') {
      if (S.job) { cancelled = true; await api('/job/cancel', { method: 'POST', body: {} }).catch(function () {}); }
      restartFrom = S.health ? S.health.pid : null; restartDeadline = Date.now() + 10000; S.restartFail = false; S.error = null;
      setState('restarting');
      api('/restart', { method: 'POST', body: {} }).catch(function () {});
      return;
    }
    if (m.type === 'retry') { S.restartFail = false; S.error = null; pushState(); return; }
    if (m.type === 'lib-add-selection') {
      var sel = figma.currentPage.selection;
      if (sel.length === 0) throw new Error('Nothing is selected. Click the library instance on the canvas (blue outline), then click + again.');
      if (sel.length > 1) throw new Error(sel.length + ' items are selected. Select only ONE instance, then click +.');
      var added = await libAddNode(sel[0], m.tag); await libSave(); S.error = null; S.libMsg = 'Wired: ' + added; pushState(); return;
    }
    if (m.type === 'lib-add-link') {
      var added2 = await libAddLink(m.url, m.tag); await libSave(); S.error = null; S.libMsg = 'Wired: ' + added2; pushState(); return;
    }
    if (m.type === 'lib-load-colours') { await importVariables(); pushState(); return; }
    if (m.type === 'lib-load-all') {
      LOAD.stop = false; S.loading = true; pushState();
      var v1 = await importVariables();
      var s1 = LOAD.stop ? 'Stopped by you.' : await scanPage(m.tag);
      S.loading = false; LOAD.stop = false;
      S.libMsg = v1 + ' ' + s1;
      pushState(); return;
    }
    if (m.type === 'expand') { figma.ui.resize(330, 460); return; }
    if (m.type === 'collapse') { figma.ui.resize(56, 56); return; }
    if (m.type === 'lib-stop') { LOAD.stop = true; S.libMsg = 'Stopping…'; pushState(); return; }
    if (m.type === 'lib-scan-file') { await scanPage(m.tag); pushState(); return; }
    if (m.type === 'lib-auto') {
      AUTO = { on: !!m.on, tag: String(m.tag || 'default').trim() || 'default' };
      try { await figma.clientStorage.setAsync(AUTO_KEY, AUTO); } catch (e) { /* ignore */ }
      S.libMsg = AUTO.on ? 'Auto-add ON: selected library components are added to ' + AUTO.tag + '.' : 'Auto-add OFF.';
      pushState(); return;
    }
    if (m.type === 'lib-remove-library') {
      LIBRARY.items = LIBRARY.items.filter(function (i) { return (i.lib || 'default') !== m.lib; });
      await libSave(); S.libMsg = null; pushState(); return;
    }
    if (m.type === 'lib-remove') {
      LIBRARY.items = LIBRARY.items.filter(function (i) { return i.key !== m.key; }); await libSave(); pushState(); return;
    }
  } catch (e) { S.error = String(e && e.message || e); pushState(); }
}

// ───────────────────────────── start ─────────────────────────────
// Auto-add: when a library instance or component is selected, wire it (once) without a click.
async function onSelectionChange() {
  if (!AUTO.on) return;
  var sel = figma.currentPage.selection;
  for (var i = 0; i < sel.length; i++) {
    var n = sel[i];
    if (n.type !== 'INSTANCE' && n.type !== 'COMPONENT') continue;
    var before = LIBRARY.items.length;
    try {
      var name = await libAddNode(n, AUTO.tag);
      if (LIBRARY.items.length !== before) { await libSave(); S.libMsg = 'Auto-added: ' + name + ' → ' + AUTO.tag; pushState(); }
    } catch (e) { /* local or not a library component: skip silently */ }
  }
}

async function main() {
  figma.showUI(__html__, { width: 56, height: 56, themeColors: true });
  figma.ui.onmessage = onUi;
  try { S.token = (await figma.clientStorage.getAsync(TOKEN_KEY)) || null; } catch (e) { S.token = null; }
  await libLoad();
  try { var a = await figma.clientStorage.getAsync(AUTO_KEY); if (a) AUTO = a; } catch (e) { /* default off */ }
  figma.on('selectionchange', function () { onSelectionChange(); });
  healthLoop(); pollLoop();
}

if (typeof __FIGLINK_TEST__ !== 'undefined') {
  __FIGLINK_TEST__.exports = { runOps: runOps, rpc: rpc, rpcEncode: rpcEncode, rpcDecode: rpcDecode, normPaint: normPaint, hexToRgb: hexToRgb, handles: handles };
} else main();
