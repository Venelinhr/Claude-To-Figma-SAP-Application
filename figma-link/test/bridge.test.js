'use strict';
// Bridge server + CLI tests (real HTTP on loopback, temp home dir).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { createBridge } = require('../lib/server');
const { request } = require('../lib/client');

const CLI = path.join(__dirname, '..', 'bin', 'figlink.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'figlink-'));

async function boot() {
  const home = tmp();
  const b = createBridge({ home, port: 0, log: () => {} });
  const port = await b.listen();
  return { b, port, home, token: b.cliToken() };
}
async function pair(port) {
  await request(port, 'POST', '/pair', { body: {} });
  // code is only known to the bridge; read it through the CLI route
  return null;
}

test('health is public, everything else needs a token', async () => {
  const { b, port } = await boot();
  const h = await request(port, 'GET', '/health');
  assert.strictEqual(h.json.name, 'figlink');
  assert.strictEqual(h.json.paired, false);
  assert.strictEqual((await request(port, 'POST', '/job', { body: { kind: 'ping' } })).status, 401);
  assert.strictEqual((await request(port, 'GET', '/job/next')).status, 401);
  await b.close();
});

test('rejects a foreign Host header and foreign browser origins', async () => {
  const { b, port } = await boot();
  const http = require('http');
  const status = (headers) => new Promise((res) => { http.get({ host: '127.0.0.1', port, path: '/health', headers }, (r) => { r.resume(); res(r.statusCode); }); });
  assert.strictEqual(await status({ Host: 'evil.example.com' }), 403);
  assert.strictEqual(await status({ Origin: 'https://evil.example.com' }), 403);
  assert.strictEqual(await status({ Origin: 'null' }), 200);
  await b.close();
});

test('pairing needs the code; wrong code fails; plugin token works, CLI token is separate', async () => {
  const { b, port, token } = await boot();
  void pair;
  assert.strictEqual((await request(port, 'POST', '/pair', { body: {} })).json.need, 'code');
  const code = (await request(port, 'GET', '/pair/code', { token })).json.code;
  assert.strictEqual((await request(port, 'POST', '/pair', { body: { code: '000000' } })).status, 400);
  const ok = await request(port, 'POST', '/pair', { body: { code } });
  assert.ok(ok.json.token && ok.json.token.length >= 32);
  assert.strictEqual((await request(port, 'GET', '/health')).json.paired, true);
  assert.strictEqual((await request(port, 'GET', '/jobs', { token: ok.json.token })).status, 200);
  assert.strictEqual((await request(port, 'POST', '/job', { token: ok.json.token, body: { kind: 'ping' } })).status, 403, 'plugin cannot enqueue jobs');
  assert.strictEqual((await request(port, 'POST', '/restart', { token: 'x'.repeat(48) })).status, 401);
  await b.close();
});

async function pairedPlugin(port, token) {
  await request(port, 'POST', '/pair', { body: {} });
  const code = (await request(port, 'GET', '/pair/code', { token })).json.code;
  return (await request(port, 'POST', '/pair', { body: { code } })).json.token;
}

test('job round trip: agent -> plugin long-poll -> result -> agent', async () => {
  const { b, port, token } = await boot();
  const pt = await pairedPlugin(port, token);
  const poll = request(port, 'GET', '/job/next?file=F1&name=My%20file&eval=1', { token: pt, timeout: 30000 }); // plugin waits
  await new Promise((r) => setTimeout(r, 100));
  const h = (await request(port, 'GET', '/health')).json;
  assert.strictEqual(h.plugin.online, true);
  assert.strictEqual(h.plugin.name, 'My file');
  assert.strictEqual(h.plugin.caps.eval, true);
  const sent = await request(port, 'POST', '/job', { token, body: { kind: 'ops', payload: { ops: [{ op: 'create', type: 'FRAME' }] }, agent: 'codex' } });
  const waiting = request(port, 'GET', '/job/wait?id=' + sent.json.jobId + '&timeout=10', { token, timeout: 15000 });
  const got = (await poll).json;
  assert.strictEqual(got.id, sent.json.jobId);
  assert.strictEqual(got.agent, 'codex');
  assert.strictEqual((await request(port, 'GET', '/health')).json.busy.agent, 'codex');
  await request(port, 'POST', '/job/result', { token: pt, body: { jobId: got.id, ok: true, result: { results: [{ id: '1:2' }] } } });
  const res = (await waiting).json;
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.result, { results: [{ id: '1:2' }] });
  const last = (await request(port, 'GET', '/health')).json.last;
  assert.strictEqual(last.status, 'done');
  assert.strictEqual(last.ops, 1);
  await b.close();
});

test('a queued job can be canceled; a running job is flagged for the plugin', async () => {
  const { b, port, token } = await boot();
  const pt = await pairedPlugin(port, token);
  const q = await request(port, 'POST', '/job', { token, body: { kind: 'ping' } });
  await request(port, 'POST', '/job/cancel', { token, body: { jobId: q.json.jobId } });
  const w = await request(port, 'GET', '/job/wait?id=' + q.json.jobId, { token });
  assert.strictEqual(w.json.status, 'canceled');
  const poll = request(port, 'GET', '/job/next', { token: pt, timeout: 30000 });
  await new Promise((r) => setTimeout(r, 50));
  const s = await request(port, 'POST', '/job', { token, body: { kind: 'ping' } });
  const job = (await poll).json;
  await request(port, 'POST', '/job/cancel', { token: pt, body: { jobId: job.id } });
  assert.strictEqual((await request(port, 'GET', '/job/status?id=' + s.json.jobId, { token: pt })).json.status, 'canceled');
  await b.close();
});

test('job body over 5 MB is refused', async () => {
  const { b, port, token } = await boot();
  const big = 'x'.repeat(5 * 1024 * 1024 + 10);
  let status;
  try { status = (await request(port, 'POST', '/job', { token, body: { kind: 'script', payload: { code: big } } })).status; } catch (e) { status = 'reset'; }
  assert.ok(status === 413 || status === 'reset', 'got ' + status);
  await b.close();
});

// ── CLI + restart, with a real child process ──
function cli(home, args, input) {
  return spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, FIGLINK_HOME: home }, input, encoding: 'utf8' });
}
async function waitFor(fn, ms = 8000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 150)); } return null; }

test('CLI: OFF → start → status ON → restart gives a new pid → stop', async () => {
  const home = tmp();
  const env = { ...process.env, FIGLINK_HOME: home, FIGLINK_PREFERRED_PORT: '41797' };
  const off = cli(home, ['status']);
  assert.strictEqual(off.status, 3, 'OFF exits 3');
  assert.match(off.stdout, /OFF/);
  const child = spawn(process.execPath, [CLI, 'start'], { env, stdio: 'ignore' });
  let port;
  try {
    const up = await waitFor(async () => { const r = cli(home, ['status', '--json']); try { const j = JSON.parse(r.stdout); return j.on ? j : null; } catch (e) { return null; } });
    assert.ok(up, 'bridge came up');
    port = up.port;
    assert.match(cli(home, ['status']).stdout, /^ON /);
    const run = cli(home, ['run', '-'], '[{"op":"create","type":"FRAME"}]');
    assert.strictEqual(run.status, 4, 'not paired / plugin offline exits 4: ' + run.stderr);
    const token = fs.readFileSync(path.join(home, 'cli-token'), 'utf8').trim();
    const r = await request(port, 'POST', '/restart', { token });
    assert.strictEqual(r.status, 202);
    const moved = await waitFor(async () => { const j = (await request(port, 'GET', '/health').catch(() => ({}))).json; return j && j.pid && j.pid !== up.pid ? j : null; }, 10000);
    assert.ok(moved, 'a new process answers after restart');
    assert.strictEqual(moved.port, port, 'same port after restart');
    const stop = cli(home, ['stop']);
    assert.strictEqual(stop.status, 0);
    assert.ok(await waitFor(async () => (cli(home, ['status']).status === 3), 5000), 'OFF after stop');
  } finally {
    child.kill();
    try { const t = fs.readFileSync(path.join(home, 'cli-token'), 'utf8').trim(); if (port) await request(port, 'POST', '/stop', { token: t }); } catch (e) { /* already gone */ }
  }
});

test('CLI usage errors exit 2', () => {
  const home = tmp();
  assert.strictEqual(cli(home, ['nonsense']).status, 2);
  assert.strictEqual(cli(home, []).status, 2);
  assert.strictEqual(cli(home, ['help']).status, 0);
});
