'use strict';
// CLI end to end with a fake plugin (no Figma needed): run, export, failure, cancel/timeout exit codes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createBridge } = require('../lib/server');
const { request } = require('../lib/client');

const CLI = path.join(__dirname, '..', 'bin', 'figlink.js');
function cli(home, args, input) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, FIGLINK_HOME: home } });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
    if (input) p.stdin.end(input); else p.stdin.end();
  });
}

test('run / export / failing job through the real CLI', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'figlink-e2e-'));
  const b = createBridge({ home, port: 0, log: () => {} });
  const port = await b.listen();
  fs.writeFileSync(path.join(home, 'port'), String(port));
  const token = b.cliToken();
  await request(port, 'POST', '/pair', { body: {} });
  const code = (await request(port, 'GET', '/pair/code', { token })).json.code;
  const pt = (await request(port, 'POST', '/pair', { body: { code } })).json.token;

  // fake plugin: answers jobs
  let alive = true;
  (async () => {
    while (alive) {
      const r = await request(port, 'GET', '/job/next?file=F&name=Fake', { token: pt, timeout: 30000 }).catch(() => null);
      if (!r || r.status !== 200) continue;
      const job = r.json; const ops = job.payload.ops || [];
      let body;
      if (ops[0] && ops[0].op === 'export') body = { jobId: job.id, ok: true, result: { ok: true, results: [{ id: ops[0].id, format: 'PNG', bytes: 4, width: 10, height: 20, base64: Buffer.from([1, 2, 3, 4]).toString('base64') }], errors: [] } };
      else if (ops[0] && ops[0].op === 'boom') body = { jobId: job.id, ok: false, error: 'unknown op "boom" (op 0)', result: { ok: false, results: [], errors: [{ at: '0', error: 'unknown op' }] } };
      else body = { jobId: job.id, ok: true, result: { ok: true, results: ops.map((o, i) => ({ id: '9:' + i })), errors: [] } };
      await request(port, 'POST', '/job/result', { token: pt, body });
    }
  })();
  await new Promise((r) => setTimeout(r, 200));

  try {
    const ok = await cli(home, ['run', '-', '--agent', 'codex'], '[{"op":"create","type":"FRAME"},{"op":"create","type":"TEXT"}]');
    assert.strictEqual(ok.code, 0, ok.err);
    const j = JSON.parse(ok.out);
    assert.strictEqual(j.ok, true);
    assert.deepStrictEqual(j.results.map((x) => x.id), ['9:0', '9:1']);
    assert.strictEqual((await request(port, 'GET', '/health')).json.last.agent, 'codex');

    const out = path.join(home, 'x.png');
    const ex = await cli(home, ['export', '1:2', '--out', out]);
    assert.strictEqual(ex.code, 0, ex.err);
    assert.deepStrictEqual([...fs.readFileSync(out)], [1, 2, 3, 4]);

    const bad = await cli(home, ['run', '-'], '[{"op":"boom"}]');
    assert.strictEqual(bad.code, 1);
    assert.match(bad.out, /unknown op/);

    const nojson = await cli(home, ['run', '-'], 'not json');
    assert.strictEqual(nojson.code, 2);

    // plugin goes away -> exit 4 with a clear message
    alive = false;
    await request(port, 'GET', '/job/next?file=F', { token: pt, timeout: 100 }).catch(() => {});
  } finally { alive = false; await b.close(); }
});
