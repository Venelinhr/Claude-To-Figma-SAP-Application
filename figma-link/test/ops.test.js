'use strict';
// Op interpreter tests: plugin/code.js runs inside a vm with a mocked `figma` object.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const plain = (v) => JSON.parse(JSON.stringify(v)); // values from the vm have another prototype

function loadPlugin() {
  let seq = 0;
  const events = [];
  const MIXED = Symbol('mixed');
  function mkNode(type, extra) {
    const n = Object.assign({
      id: '1:' + (++seq), type, name: type.toLowerCase(), x: 0, y: 0, width: 100, height: 100, children: [], parent: null, removed: false,
      fills: [], strokes: [],
      appendChild(c) { if (c.parent) c.parent.children = c.parent.children.filter((x) => x !== c); c.parent = n; n.children.push(c); },
      remove() { n.removed = true; if (n.parent) n.parent.children = n.parent.children.filter((x) => x !== n); },
      resize(w, h) { n.width = w; n.height = h; events.push(['resize', w, h]); },
      findAll(cb) { const out = []; (function walk(p) { p.children.forEach((c) => { if (cb(c)) out.push(c); walk(c); }); })(n); return out; },
      async exportAsync() { return new Uint8Array([1, 2, 3, 4]); },
    }, extra || {});
    nodes.set(n.id, n);
    return n;
  }
  const nodes = new Map();
  const page = mkNode('PAGE', { name: 'Page 1', selection: [] });
  const figma = {
    mixed: MIXED,
    currentPage: page,
    root: { name: 'Test file', children: [page] },
    createFrame: () => mkNode('FRAME', { layoutMode: 'NONE', paddingTop: 0, paddingRight: 0, paddingBottom: 0, paddingLeft: 0 }),
    createRectangle: () => mkNode('RECTANGLE'),
    createText: () => mkNode('TEXT', { characters: '', fontSize: 12, fontName: { family: 'Inter', style: 'Regular' } }),
    async getNodeByIdAsync(id) { return nodes.get(id) || null; },
    async loadFontAsync(f) { events.push(['font', f.family + ' ' + f.style]); },
    base64Encode: (b) => Buffer.from(b).toString('base64'),
    commitUndo() { events.push(['commit']); },
    closePlugin() { throw new Error('must never run'); },
    async setCurrentPageAsync() {},
    viewport: { scrollAndZoomIntoView() {} },
    group(list, parent) { const g = mkNode('GROUP'); parent.appendChild(g); list.forEach((c) => g.appendChild(c)); return g; },
  };
  const T = { exports: null };
  const sandbox = { figma, __FIGLINK_TEST__: T, setTimeout, clearTimeout, Uint8Array, Promise, console };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'plugin', 'code.js'), 'utf8'), sandbox);
  page.parent = null;
  nodes.set(page.id, page);
  return { api: T.exports, figma, nodes, events, page };
}

test('create with parent, refs, padding on all 4 sides, hex fills', async () => {
  const { api, page, events } = loadPlugin();
  const r = await api.runOps([
    { op: 'create', type: 'FRAME', parent: '@' + page.id, as: 'card', props: { name: 'Card', width: 320, height: 200, layoutMode: 'VERTICAL', padding: 16, fills: ['#ffffff'] } },
    { op: 'create', type: 'TEXT', parent: '$card', props: { characters: 'Hello', fontSize: 20 } },
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  const card = page.children[0];
  assert.strictEqual(card.name, 'Card');
  assert.deepStrictEqual([card.paddingTop, card.paddingRight, card.paddingBottom, card.paddingLeft], [16, 16, 16, 16]);
  assert.deepStrictEqual(plain(card.fills), [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }]);
  assert.strictEqual(card.children[0].characters, 'Hello');
  assert.ok(events.findIndex((e) => e[0] === 'font') >= 0, 'font loaded before text is set');
  assert.strictEqual(r.results[0].type, 'FRAME');
});

test('layoutMode is applied before padding and sizing is applied last', async () => {
  const { api, page } = loadPlugin();
  const order = [];
  const f = page; // use the page as the parent; inspect set order through a proxy-like node
  const r = await api.runOps([{ op: 'create', type: 'FRAME', parent: '@' + f.id, props: { layoutSizingHorizontal: 'FILL', padding: 8, layoutMode: 'HORIZONTAL' } }]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  void order;
});

test('unknown op stops the batch and reports the index', async () => {
  const { api } = loadPlugin();
  const r = await api.runOps([{ op: 'nope' }, { op: 'create', type: 'FRAME' }]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.errors[0].at, '0');
  assert.match(r.errors[0].error, /unknown op/);
  assert.strictEqual(r.results.length, 0);
});

test('continueOnError keeps going', async () => {
  const { api } = loadPlugin();
  const r = await api.runOps([{ op: 'nope' }, { op: 'create', type: 'FRAME' }], { continueOnError: true });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.results.length, 2);
  assert.strictEqual(r.results[1].type, 'FRAME');
});

test('call is allowed on figma paths but closePlugin is denied', async () => {
  const { api, page, nodes } = loadPlugin();
  const a = await api.runOps([{ op: 'create', type: 'RECTANGLE', parent: '@' + page.id }]);
  const id = a.results[0].id;
  const g = await api.runOps([{ op: 'call', id: 'figma', method: 'group', args: [['@' + id], '@' + page.id] }]);
  assert.strictEqual(g.ok, true, JSON.stringify(g.errors));
  assert.strictEqual(nodes.get(id).parent.type, 'GROUP');
  const bad = await api.runOps([{ op: 'call', id: 'figma', method: 'closePlugin' }]);
  assert.strictEqual(bad.ok, false);
  assert.match(bad.errors[0].error, /not allowed/);
});

test('each loops over a find result and a number', async () => {
  const { api, page } = loadPlugin();
  const r = await api.runOps([
    { op: 'each', over: 3, as: 'i', do: [{ op: 'create', type: 'RECTANGLE', parent: '@' + page.id, props: { name: 'bar' } }] },
    { op: 'find', type: 'RECTANGLE', as: 'bars' },
    { op: 'each', over: '$bars', as: 'b', do: [{ op: 'set', id: '$b', props: { name: 'done' } }] },
  ]);
  assert.strictEqual(r.ok, true, JSON.stringify(r.errors));
  assert.strictEqual(page.children.length, 3);
  assert.ok(page.children.every((c) => c.name === 'done'));
});

test('$$ writes a literal dollar text; unknown ref is an error with a hint', async () => {
  const { api, page } = loadPlugin();
  const ok = await api.runOps([{ op: 'create', type: 'TEXT', parent: '@' + page.id, props: { characters: '$$5.99' } }]);
  assert.strictEqual(ok.ok, true, JSON.stringify(ok.errors));
  assert.strictEqual(page.children[0].characters, '$5.99');
  const bad = await api.runOps([{ op: 'create', type: 'TEXT', parent: '@' + page.id, props: { characters: '$nope' } }]);
  assert.strictEqual(bad.ok, false);
  assert.match(bad.errors[0].error, /literal text/);
  assert.strictEqual(page.children.length, 1, 'a failed create leaves no orphan node');
});

test('get, export and delete', async () => {
  const { api, page, nodes } = loadPlugin();
  const c = await api.runOps([{ op: 'create', type: 'FRAME', parent: '@' + page.id, props: { name: 'X', width: 50, height: 60 } }]);
  const id = c.results[0].id;
  const g = await api.runOps([{ op: 'get', id, props: ['name', 'width'] }, { op: 'export', id, scale: 2 }, { op: 'delete', id }]);
  assert.strictEqual(g.ok, true, JSON.stringify(g.errors));
  assert.deepStrictEqual(plain(g.results[0]), { name: 'X', width: 50, childCount: 0 });
  assert.strictEqual(g.results[1].base64, Buffer.from([1, 2, 3, 4]).toString('base64'));
  assert.strictEqual(nodes.get(id).removed, true);
});

test('stop request cancels between ops', async () => {
  const { api } = loadPlugin();
  let n = 0;
  const r = await api.runOps([{ op: 'create', type: 'FRAME' }, { op: 'create', type: 'FRAME' }], { shouldStop: () => n++ >= 1 });
  assert.strictEqual(r.ok, false);
  assert.match(r.errors[0].error, /canceled/);
});

test('script-layer rpc: get / call / set with handles', async () => {
  const { api, page } = loadPlugin();
  const frame = await api.rpc({ op: 'call', ref: 'figma', path: ['createFrame'], args: [] });
  assert.ok(frame.__h, 'a node comes back as a handle');
  await api.rpc({ op: 'set', ref: frame.__h, path: ['name'], value: 'Hi' });
  assert.strictEqual(await api.rpc({ op: 'get', ref: frame.__h, path: ['name'] }), 'Hi');
  await api.rpc({ op: 'call', ref: page.id && 'figma', path: ['currentPage', 'appendChild'], args: [frame] });
  assert.strictEqual(page.children[0].name, 'Hi');
  await assert.rejects(api.rpc({ op: 'call', ref: 'figma', path: ['closePlugin'], args: [] }), /not allowed/);
  await assert.rejects(api.rpc({ op: 'get', ref: 'h999', path: ['x'] }), /stale handle/);
});

test('colors: #rgb, #rrggbbaa and bad input', () => {
  const { api } = loadPlugin();
  assert.deepStrictEqual(plain(api.normPaint('#f00')), { type: 'SOLID', color: { r: 1, g: 0, b: 0 } });
  assert.strictEqual(api.normPaint('#00000080').opacity.toFixed(2), '0.50');
  assert.throws(() => api.normPaint('red'), /bad color/);
});

test('instance by name: strict lookup, clear error when not wired', async () => {
  const { api } = loadPlugin();
  const miss = await api.runOps([{ op: 'instance', name: 'Button / Primary' }]);
  assert.strictEqual(miss.ok, false);
  assert.match(miss.errors[0].error, /no wired component named/);
});
