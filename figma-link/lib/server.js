'use strict';
// Figma Link bridge server. Loopback only, no dependencies, Node 18+.
// Agents (Claude Code, Codex, ...) talk to it with the figlink CLI; the Figma plugin long-polls it.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const VERSION = '0.1.0';
const BASE_PORT = 41790;
const PORT_COUNT = 10;
const MAX_JOB_BYTES = 5 * 1024 * 1024; // job from agent
const MAX_RESULT_BYTES = 25 * 1024 * 1024; // result from plugin (PNG export etc.)
const PLUGIN_ONLINE_MS = 30000;
const QUEUE_TTL_MS = 120000;
const POLL_MS = 20000;

function homeDir() { return process.env.FIGLINK_HOME || path.join(os.homedir(), '.figlink'); }
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function same(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function createBridge(opts = {}) {
  const HOME = opts.home || homeDir();
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(HOME, 0o700); } catch (e) { /* best effort */ }
  const log = opts.log || ((...a) => console.log(new Date().toISOString().slice(11, 19), ...a));

  // --- tokens ---------------------------------------------------------------
  const cliTokenFile = path.join(HOME, 'cli-token');
  let cliToken;
  try { cliToken = fs.readFileSync(cliTokenFile, 'utf8').trim(); } catch (e) { /* new */ }
  if (!cliToken || cliToken.length < 32) {
    cliToken = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(cliTokenFile, cliToken + '\n', { mode: 0o600 });
  }
  const pluginFile = path.join(HOME, 'plugin.json');
  let pluginHash = null;
  try { pluginHash = JSON.parse(fs.readFileSync(pluginFile, 'utf8')).hash || null; } catch (e) { /* none */ }

  function roleOf(req) {
    const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
    if (!m) return null;
    if (same(m[1], cliToken)) return 'cli';
    if (pluginHash && same(sha(m[1]), pluginHash)) return 'plugin';
    return null;
  }

  // --- state ----------------------------------------------------------------
  const startedAt = Date.now();
  const jobs = new Map(); // id -> job
  const history = []; // recent finished jobs (summary)
  const pollers = []; // {res, file, timer}
  const waiters = new Map(); // jobId -> [{res, timer}]
  let plugin = { seen: 0, file: null, name: null, page: null, caps: {} };
  let pairing = null; // {code, expires, tries}
  let port = 0;
  let server = null;
  let seq = 0;

  const pluginOnline = () => Date.now() - plugin.seen < PLUGIN_ONLINE_MS;
  const busyJob = () => [...jobs.values()].find((j) => j.status === 'running') || null;

  function summary(j) {
    return {
      id: j.id, kind: j.kind, agent: j.agent, status: j.status,
      ms: j.finished && j.started ? j.finished - j.started : null,
      ops: j.kind === 'ops' && j.payload && Array.isArray(j.payload.ops) ? j.payload.ops.length : null,
      error: j.error || null, at: j.created,
    };
  }
  function finish(j, status, extra) {
    if (j.finished) return;
    j.status = status; j.finished = Date.now();
    if (extra) Object.assign(j, extra);
    history.unshift(summary(j));
    if (history.length > 20) history.pop();
    for (const w of waiters.get(j.id) || []) { clearTimeout(w.timer); reply(w.res, 200, publicJob(j)); }
    waiters.delete(j.id);
    setTimeout(() => jobs.delete(j.id), 5 * 60000).unref();
  }
  const publicJob = (j) => ({ ok: j.status === 'done', jobId: j.id, status: j.status, error: j.error || null, result: j.result === undefined ? null : j.result, ms: j.finished && j.started ? j.finished - j.started : null });

  function dispatch() {
    // give the oldest queued job to a waiting plugin poller
    const queued = [...jobs.values()].filter((j) => j.status === 'queued').sort((a, b) => a.created - b.created);
    for (const j of queued) {
      if (Date.now() - j.created > QUEUE_TTL_MS) { j.error = 'plugin did not pick up the job in time'; finish(j, 'error'); continue; }
      const i = pollers.findIndex((p) => !j.file || !p.file || p.file === j.file);
      if (i < 0) continue;
      const p = pollers.splice(i, 1)[0];
      clearTimeout(p.timer);
      j.status = 'running'; j.started = Date.now();
      reply(p.res, 200, { id: j.id, kind: j.kind, payload: j.payload, agent: j.agent });
    }
  }
  setInterval(dispatch, 5000).unref(); // also expires stale queued jobs

  // --- http helpers -----------------------------------------------------------
  function cors(req, res) {
    const o = req.headers.origin;
    if (o === 'null') res.setHeader('Access-Control-Allow-Origin', 'null');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Vary', 'Origin');
  }
  function reply(res, code, obj) {
    if (res.writableEnded) return;
    if (code === 204) { res.writeHead(204); return res.end(); }
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(body);
  }
  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      let size = 0; const parts = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) { reject(Object.assign(new Error('body too large'), { code: 413 })); req.destroy(); return; }
        parts.push(c);
      });
      req.on('end', () => {
        const t = Buffer.concat(parts).toString('utf8');
        if (!t) return resolve({});
        try { resolve(JSON.parse(t)); } catch (e) { reject(Object.assign(new Error('invalid JSON'), { code: 400 })); }
      });
      req.on('error', reject);
    });
  }

  function health() {
    const b = busyJob();
    return {
      ok: true, name: 'figlink', version: VERSION, pid: process.pid, port,
      uptime: Math.round((Date.now() - startedAt) / 1000),
      supervised: process.env.FIGLINK_LAUNCHD === '1',
      paired: !!pluginHash,
      plugin: { online: pluginOnline(), ageMs: plugin.seen ? Date.now() - plugin.seen : null, file: plugin.file, name: plugin.name, page: plugin.page, caps: plugin.caps },
      busy: b ? { id: b.id, kind: b.kind, ops: summary(b).ops, agent: b.agent } : null,
      queued: [...jobs.values()].filter((j) => j.status === 'queued').length,
      last: history[0] || null,
    };
  }

  function newCode() {
    pairing = { code: String(crypto.randomInt(100000, 1000000)), expires: Date.now() + 120000, tries: 0 };
    log('PAIR CODE:', pairing.code, '(valid 2 minutes) — type it in the Figma Link plugin');
    return pairing;
  }

  function restartSelf() {
    log('restarting');
    const supervised = process.env.FIGLINK_LAUNCHD === '1';
    const done = () => {
      if (!supervised) {
        // start a fresh detached copy; it retries the port until we are gone
        let out = 'ignore';
        try { out = fs.openSync(path.join(HOME, 'bridge.log'), 'a'); } catch (e) { /* ignore */ }
        const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
          detached: true, stdio: ['ignore', out, out], env: { ...process.env, FIGLINK_PREFERRED_PORT: String(port) },
        });
        child.unref();
      }
      process.exit(0);
    };
    try { server.close(done); setTimeout(done, 1500).unref(); } catch (e) { done(); }
    if (server.closeAllConnections) server.closeAllConnections();
  }

  // --- routes -------------------------------------------------------------------
  async function handle(req, res) {
    cors(req, res);
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (host !== 'localhost' && host !== '127.0.0.1') return reply(res, 403, { error: 'bad host' });
    if (req.headers.origin && req.headers.origin !== 'null') return reply(res, 403, { error: 'origin not allowed' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;
    const q = u.searchParams;
    const role = roleOf(req);
    const need = (...roles) => { if (!roles.includes(role)) { reply(res, role ? 403 : 401, { error: role ? 'forbidden' : 'unauthorized' }); return false; } return true; };

    if (req.method === 'GET' && p === '/health') return reply(res, 200, health());

    if (req.method === 'POST' && p === '/pair') {
      const b = await readBody(req, 4096);
      if (!b.code) { newCode(); return reply(res, 200, { need: 'code' }); }
      if (!pairing || Date.now() > pairing.expires) return reply(res, 400, { error: 'code expired, click Connect again' });
      if (++pairing.tries > 5) { pairing = null; return reply(res, 429, { error: 'too many tries, click Connect again' }); }
      if (!same(b.code, pairing.code)) return reply(res, 400, { error: 'wrong code' });
      const token = crypto.randomBytes(24).toString('hex');
      pluginHash = sha(token);
      fs.writeFileSync(pluginFile, JSON.stringify({ hash: pluginHash, at: Date.now() }), { mode: 0o600 });
      pairing = null;
      log('plugin paired');
      return reply(res, 200, { token });
    }
    if (req.method === 'GET' && p === '/pair/code') {
      if (!need('cli')) return;
      const c = pairing && Date.now() < pairing.expires ? pairing : newCode();
      return reply(res, 200, { code: c.code, expiresInSec: Math.round((c.expires - Date.now()) / 1000) });
    }
    if (req.method === 'POST' && p === '/unpair') {
      if (!need('cli')) return;
      pluginHash = null; try { fs.unlinkSync(pluginFile); } catch (e) { /* none */ }
      return reply(res, 200, { ok: true });
    }

    // plugin long-poll (also the heartbeat)
    if (req.method === 'GET' && p === '/job/next') {
      if (!need('plugin')) return;
      plugin = { seen: Date.now(), file: q.get('file') || null, name: q.get('name') || null, page: q.get('page') || null, caps: { eval: q.get('eval') === '1' } };
      const entry = { res, file: plugin.file };
      entry.timer = setTimeout(() => { const i = pollers.indexOf(entry); if (i >= 0) pollers.splice(i, 1); reply(res, 204); }, POLL_MS);
      req.on('close', () => { const i = pollers.indexOf(entry); if (i >= 0) { pollers.splice(i, 1); clearTimeout(entry.timer); } });
      // a newer poll from the same file replaces older ones
      for (let i = pollers.length - 1; i >= 0; i--) if (pollers[i].file === entry.file) { clearTimeout(pollers[i].timer); reply(pollers[i].res, 204); pollers.splice(i, 1); }
      pollers.push(entry);
      return dispatch();
    }
    if (req.method === 'GET' && p === '/job/status') {
      if (!need('plugin', 'cli')) return;
      const j = jobs.get(q.get('id') || '');
      return reply(res, 200, { status: j ? j.status : 'unknown' });
    }
    if (req.method === 'POST' && p === '/job/result') {
      if (!need('plugin')) return;
      const b = await readBody(req, MAX_RESULT_BYTES);
      const j = jobs.get(b.jobId);
      if (!j) return reply(res, 404, { error: 'unknown job' });
      plugin.seen = Date.now();
      if (b.ok) finish(j, j.status === 'canceled' ? 'canceled' : 'done', { result: b.result });
      else finish(j, j.status === 'canceled' ? 'canceled' : 'error', { error: b.error || 'failed', result: b.result });
      return reply(res, 200, { ok: true });
    }

    // agent side
    if (req.method === 'POST' && p === '/job') {
      if (!need('cli')) return;
      const b = await readBody(req, MAX_JOB_BYTES);
      if (!['ops', 'script', 'ping'].includes(b.kind)) return reply(res, 400, { error: 'kind must be ops, script or ping' });
      const id = 'j' + (++seq) + '_' + crypto.randomBytes(3).toString('hex');
      const j = { id, kind: b.kind, payload: b.payload || {}, agent: String(b.agent || 'cli').slice(0, 24), file: b.file || null, status: 'queued', created: Date.now() };
      jobs.set(id, j);
      log('job', id, j.kind, '(' + j.agent + ')');
      reply(res, 200, { jobId: id, pluginOnline: pluginOnline() });
      return dispatch();
    }
    if (req.method === 'GET' && p === '/job/wait') {
      if (!need('cli')) return;
      const j = jobs.get(q.get('id') || '');
      if (!j) return reply(res, 404, { error: 'unknown job' });
      if (j.finished) return reply(res, 200, publicJob(j));
      const secs = Math.min(Math.max(Number(q.get('timeout')) || 25, 1), 60);
      const w = { res };
      w.timer = setTimeout(() => { const a = waiters.get(j.id) || []; waiters.set(j.id, a.filter((x) => x !== w)); reply(res, 202, { jobId: j.id, status: j.status }); }, secs * 1000);
      waiters.set(j.id, [...(waiters.get(j.id) || []), w]);
      return;
    }
    if (req.method === 'POST' && p === '/job/cancel') {
      if (!need('cli', 'plugin')) return;
      const b = await readBody(req, 4096);
      const list = b.jobId ? [jobs.get(b.jobId)] : [...jobs.values()].filter((j) => j.status === 'queued' || j.status === 'running');
      let n = 0;
      for (const j of list) {
        if (!j || j.finished) continue;
        n++;
        if (j.status === 'queued') { j.error = 'canceled'; finish(j, 'canceled'); }
        else { j.status = 'canceled'; } // running: the plugin sees it on /job/status and stops
      }
      return reply(res, 200, { canceled: n });
    }
    if (req.method === 'GET' && p === '/jobs') {
      if (!need('cli', 'plugin')) return;
      return reply(res, 200, { jobs: history });
    }
    // wired component library: written by the plugin, read by agents
    const libFile = path.join(HOME, 'library.json');
    if (req.method === 'POST' && p === '/library') {
      if (!need('plugin')) return;
      const b = await readBody(req, 512 * 1024);
      const items = Array.isArray(b.items) ? b.items.slice(0, 2000).map((i) => ({ lib: String(i.lib || 'default').slice(0, 80), name: String(i.name || '').slice(0, 200), key: String(i.key || '').slice(0, 100), type: String(i.type || 'COMPONENT').slice(0, 20) })) : [];
      fs.writeFileSync(libFile, JSON.stringify({ updated: Date.now(), file: plugin.file, items }, null, 2), { mode: 0o600 });
      return reply(res, 200, { ok: true, count: items.length });
    }
    if (req.method === 'GET' && p === '/library') {
      if (!need('cli')) return;
      let lib = { items: [] };
      try { lib = JSON.parse(fs.readFileSync(libFile, 'utf8')); } catch (e) { /* none wired yet */ }
      return reply(res, 200, lib);
    }
    if (req.method === 'POST' && p === '/restart') {
      if (!need('cli', 'plugin')) return;
      reply(res, 202, { ok: true, restarting: true, pid: process.pid });
      return setTimeout(restartSelf, 100);
    }
    if (req.method === 'POST' && p === '/stop') {
      if (!need('cli')) return;
      reply(res, 200, { ok: true });
      return setTimeout(() => { log('stopped by CLI'); process.exit(0); }, 100);
    }
    return reply(res, 404, { error: 'not found' });
  }

  function onRequest(req, res) {
    handle(req, res).catch((e) => reply(res, e && e.code === 413 ? 413 : e && e.code === 400 ? 400 : 500, { error: String((e && e.message) || e) }));
  }

  // --- listen: preferred port, else the first free one ------------------------------
  function listen(preferred) {
    const first = Number(preferred || process.env.FIGLINK_PREFERRED_PORT || opts.port || BASE_PORT);
    const candidates = opts.port === 0 ? [0] : [first, ...Array.from({ length: PORT_COUNT }, (_, i) => BASE_PORT + i).filter((x) => x !== first)];
    const retryMs = process.env.FIGLINK_PREFERRED_PORT ? 5000 : 0; // a restarted copy waits for the old one to leave
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
      let i = 0;
      const tryNext = () => {
        if (i >= candidates.length) return reject(new Error('no free port in ' + BASE_PORT + '-' + (BASE_PORT + PORT_COUNT - 1)));
        server = http.createServer(onRequest);
        server.on('error', (e) => {
          if (e.code === 'EADDRINUSE') {
            if (i === 0 && Date.now() - t0 < retryMs) return setTimeout(tryNext, 150); // same port again
            i++; return tryNext();
          }
          reject(e);
        });
        server.listen(candidates[i], '127.0.0.1', () => {
          port = server.address().port;
          fs.writeFileSync(path.join(HOME, 'port'), String(port));
          log('figlink bridge ON · http://127.0.0.1:' + port + (pluginHash ? ' · paired' : ' · not paired (open the plugin and click Connect)'));
          resolve(port);
        });
      };
      tryNext();
    });
  }
  function close() { return new Promise((r) => { if (server.closeAllConnections) server.closeAllConnections(); server.close(r); }); }

  return { listen, close, health, get port() { return port; }, home: HOME, cliToken: () => cliToken };
}

module.exports = { createBridge, VERSION, BASE_PORT, PORT_COUNT, homeDir };
