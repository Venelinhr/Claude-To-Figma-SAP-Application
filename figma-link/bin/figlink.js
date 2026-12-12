#!/usr/bin/env node
'use strict';
// figlink — start/stop/status the Figma Link bridge, and send work to Figma.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { createBridge, homeDir, VERSION } = require('../lib/server');
const { request, readToken, findBridge } = require('../lib/client');

const ROOT = path.join(__dirname, '..');
const LABEL = 'com.figlink.bridge';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', LABEL + '.plist');
const HOME = homeDir();
const EXIT = { OK: 0, FAIL: 1, USAGE: 2, BRIDGE_DOWN: 3, PLUGIN_OFFLINE: 4, TIMEOUT: 5 };

const argv = process.argv.slice(2);
const cmd = argv[0];
const rest = argv.slice(1);
const flag = (n, d) => { const i = rest.indexOf('--' + n); if (i < 0) return d; const v = rest[i + 1]; return v === undefined || v.startsWith('--') ? true : v; };
const VALUE_FLAGS = ['timeout', 'agent', 'file', 'scale', 'out', 'format'];
const positional = () => rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.includes(rest[i - 1].replace(/^--/, '')) && rest[i - 1].startsWith('--')));
const out = (o) => process.stdout.write((typeof o === 'string' ? o : JSON.stringify(o, null, 2)) + '\n');
const err = (s) => process.stderr.write(s + '\n');
const agentName = () => String(flag('agent', process.env.FIGLINK_AGENT || (process.env.CODEX_HOME || process.env.CODEX_SANDBOX ? 'codex' : process.env.CLAUDECODE ? 'claude' : 'cli')));

function readInput(file) {
  if (!file || file === '-') return fs.readFileSync(0, 'utf8');
  return fs.readFileSync(file, 'utf8');
}
const loadedUid = () => (process.getuid ? process.getuid() : 501);
const installed = () => fs.existsSync(PLIST);
const lc = (...a) => spawnSync('launchctl', a, { encoding: 'utf8' });

async function needBridge() {
  const b = await findBridge();
  if (!b) { err('figlink is OFF. Start it:  figlink start   (or once: figlink install)'); process.exit(EXIT.BRIDGE_DOWN); }
  return b;
}
function needToken() {
  const t = readToken();
  if (!t) { err('No token in ' + HOME + '. Start the bridge once: figlink start'); process.exit(EXIT.BRIDGE_DOWN); }
  return t;
}

async function status(asJson) {
  const b = await findBridge();
  if (!b) {
    if (asJson) out({ on: false });
    else out('OFF — bridge is not running.\n  start now:    figlink start\n  always on:    figlink install');
    return EXIT.BRIDGE_DOWN;
  }
  const h = b.health;
  if (asJson) { out({ on: true, ...h }); return 0; }
  const lines = [];
  lines.push('ON  · port ' + b.port + ' · v' + h.version + ' · up ' + h.uptime + 's' + (h.supervised ? ' · auto-start' : ''));
  if (!h.paired) lines.push('NOT PAIRED — open the Figma Link plugin, click Connect, then run: figlink pair-code');
  else if (!h.plugin.online) lines.push('Plugin NOT connected — open the "Figma Link" plugin in Figma');
  else lines.push('Plugin connected · file "' + (h.plugin.name || h.plugin.file) + '" · seen ' + Math.round(h.plugin.ageMs / 1000) + 's ago' + (h.plugin.caps && h.plugin.caps.eval ? ' · script mode OK' : ' · ops mode only'));
  if (h.busy) lines.push('Working: ' + h.busy.kind + (h.busy.ops ? ' (' + h.busy.ops + ' ops)' : '') + ' from ' + h.busy.agent);
  if (h.last) lines.push('Last job: ' + h.last.status + (h.last.ms != null ? ' · ' + h.last.ms + 'ms' : '') + ' · ' + h.last.kind + ' · ' + h.last.agent);
  out(lines.join('\n'));
  return 0;
}

// Send a job, wait for the result, print it. Exit code tells the agent what happened.
async function submit(kind, payload) {
  const b = await needBridge();
  const token = needToken();
  if (!b.health.paired) { err('Plugin is not paired yet. In Figma: run "Figma Link" and click Connect; then:  figlink pair-code'); process.exit(EXIT.PLUGIN_OFFLINE); }
  if (!b.health.plugin.online) { err('Plugin is not connected. Open the "Figma Link" plugin in the Figma file (status must be green).'); process.exit(EXIT.PLUGIN_OFFLINE); }
  const r = await request(b.port, 'POST', '/job', { token, body: { kind, payload, agent: agentName(), file: flag('file') || undefined } });
  if (r.status !== 200) { err('bridge refused the job: ' + JSON.stringify(r.json)); process.exit(EXIT.FAIL); }
  const id = r.json.jobId;
  const total = Number(flag('timeout', 120)) * 1000;
  const t0 = Date.now();
  while (Date.now() - t0 < total) {
    const w = await request(b.port, 'GET', '/job/wait?id=' + id + '&timeout=20', { token, timeout: 30000 });
    if (w.status === 200) return w.json;
    if (w.status !== 202) { err('wait failed: ' + JSON.stringify(w.json)); process.exit(EXIT.FAIL); }
  }
  await request(b.port, 'POST', '/job/cancel', { token, body: { jobId: id } }).catch(() => {});
  err('timeout after ' + total / 1000 + 's — job canceled');
  process.exit(EXIT.TIMEOUT);
}

function finishJob(res, { quietResult } = {}) {
  if (res.ok) { out(quietResult ? quietResult(res) : { ok: true, ms: res.ms, ...res.result }); return EXIT.OK; }
  out({ ok: false, error: res.error, ...(res.result || {}) });
  return EXIT.FAIL;
}

function plist() {
  const node = process.execPath;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${node}</string><string>${path.join(ROOT, 'bin', 'figlink.js')}</string><string>serve</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>3</integer>
  <key>StandardOutPath</key><string>${path.join(HOME, 'bridge.log')}</string>
  <key>StandardErrorPath</key><string>${path.join(HOME, 'bridge.log')}</string>
  <key>EnvironmentVariables</key><dict><key>FIGLINK_LAUNCHD</key><string>1</string><key>FIGLINK_HOME</key><string>${HOME}</string></dict>
</dict></plist>
`;
}

const HELP = `figlink ${VERSION} — Claude / Codex ⇄ Figma over a local port (no API key, no MCP)

Bridge (human):
  figlink start            run the bridge in this Terminal (Ctrl+C stops it)
  figlink install          start it always, at login, and restart on crash (recommended)
  figlink restart | stop | uninstall
  figlink status [--json]  is it ON / OFF, paired, plugin connected, last job
  figlink pair-code        show the code to type into the plugin (first time only)
  figlink unpair

Work (agents):
  figlink run <ops.json|->      run a batch of JSON ops (see: figlink help --agent)
  figlink script <file.js|->    run JavaScript (like use_figma) when the plugin shows "script mode OK"
  figlink export <nodeId> [--scale 2] [--out file.png]
  figlink ping
  options: --timeout <sec> (default 120)  --agent <name>  --file <figma file key>
Exit codes: 0 ok · 1 job failed · 2 usage · 3 bridge OFF · 4 plugin not connected · 5 timeout
`;

async function main() {
  switch (cmd) {
    case 'serve': case 'start': {
      const existing = await findBridge();
      if (existing && cmd === 'start') { out('Already ON on port ' + existing.port + '. Use: figlink status | figlink restart'); process.exit(0); }
      const bridge = createBridge();
      await bridge.listen();
      process.on('SIGINT', () => { console.log('\nfiglink stopped'); process.exit(0); });
      process.on('SIGTERM', () => process.exit(0));
      return; // keep running
    }
    case 'status': process.exit(await status(rest.includes('--json')));
    case 'install': {
      if (process.platform !== 'darwin') { err('install is macOS only (LaunchAgent). Use: figlink start'); process.exit(EXIT.USAGE); }
      fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.dirname(PLIST), { recursive: true });
      fs.writeFileSync(PLIST, plist());
      lc('bootout', 'gui/' + loadedUid() + '/' + LABEL);
      const r = lc('bootstrap', 'gui/' + loadedUid(), PLIST);
      if (r.status !== 0) { err('launchctl failed: ' + (r.stderr || '').trim()); process.exit(EXIT.FAIL); }
      await new Promise((r2) => setTimeout(r2, 1200));
      out('Installed. The bridge now starts at login and restarts if it stops.');
      process.exit(await status(false));
    }
    case 'uninstall': {
      lc('bootout', 'gui/' + loadedUid() + '/' + LABEL);
      try { fs.unlinkSync(PLIST); } catch (e) { /* none */ }
      out('Uninstalled auto-start.'); process.exit(0);
    }
    case 'restart': {
      const b = await findBridge();
      if (installed()) {
        const r = lc('kickstart', '-k', 'gui/' + loadedUid() + '/' + LABEL);
        if (r.status !== 0) { err('launchctl: ' + (r.stderr || '').trim()); process.exit(EXIT.FAIL); }
      } else if (b) {
        await request(b.port, 'POST', '/restart', { token: needToken() });
      } else {
        fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
        const fd = fs.openSync(path.join(HOME, 'bridge.log'), 'a');
        spawn(process.execPath, [__filename, 'serve'], { detached: true, stdio: ['ignore', fd, fd] }).unref();
      }
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const n = await findBridge();
        if (n && (!b || n.health.pid !== b.health.pid)) { out('Restarted · port ' + n.port); process.exit(0); }
      }
      err('Restart failed (no bridge after 12 s). Run: figlink start'); process.exit(EXIT.BRIDGE_DOWN);
    }
    case 'stop': {
      const b = await findBridge();
      if (installed()) lc('bootout', 'gui/' + loadedUid() + '/' + LABEL);
      else if (b) await request(b.port, 'POST', '/stop', { token: needToken() }).catch(() => {});
      out(b || installed() ? 'Stopped.' + (installed() ? '' : '') : 'Was already OFF.'); process.exit(0);
    }
    case 'pair-code': {
      const b = await needBridge();
      const r = await request(b.port, 'GET', '/pair/code', { token: needToken() });
      out('Pair code: ' + r.json.code + '   (valid ' + r.json.expiresInSec + 's) — type it in the Figma Link plugin'); process.exit(0);
    }
    case 'unpair': {
      const b = await needBridge();
      await request(b.port, 'POST', '/unpair', { token: needToken() }); out('Unpaired.'); process.exit(0);
    }
    case 'ping': { process.exit(finishJob(await submit('ping', {}))); }
    case 'library': {
      const b = await needBridge();
      const r = await request(b.port, 'GET', '/library', { token: needToken() });
      if (r.status !== 200) { err('cannot read library: ' + JSON.stringify(r.json)); process.exit(EXIT.FAIL); }
      const items = (r.json && r.json.items) || [];
      if (!items.length) { out('No library wired yet. In Figma: select an instance of the component, then click + in Figma Link.'); process.exit(0); }
      const libs = [...new Set(items.map((i) => i.lib || 'default'))];
      out({ file: r.json.file || null, libraries: libs, components: items.map((i) => ({ library: i.lib || 'default', name: i.name, type: i.type })) });
      process.exit(0);
    }
    case 'run': {
      let ops;
      try { ops = JSON.parse(readInput(positional()[0])); } catch (e) { err('cannot read ops JSON: ' + e.message); process.exit(EXIT.USAGE); }
      const payload = Array.isArray(ops) ? { ops } : ops;
      if (!payload || !Array.isArray(payload.ops)) { err('ops JSON must be an array or {"ops":[...]}'); process.exit(EXIT.USAGE); }
      process.exit(finishJob(await submit('ops', payload)));
    }
    case 'script': {
      let code;
      try { code = readInput(positional()[0]); } catch (e) { err('cannot read script: ' + e.message); process.exit(EXIT.USAGE); }
      process.exit(finishJob(await submit('script', { code })));
    }
    case 'export': {
      const id = positional()[0];
      if (!id) { err('usage: figlink export <nodeId> [--scale 2] [--out file.png]'); process.exit(EXIT.USAGE); }
      const res = await submit('ops', { ops: [{ op: 'export', id, scale: Number(flag('scale', 2)), format: String(flag('format', 'PNG')).toUpperCase() }] });
      if (!res.ok) process.exit(finishJob(res));
      const e = res.result.results[0];
      const file = String(flag('out', 'figlink-' + id.replace(/[^\w]+/g, '_') + '.' + (e.format || 'PNG').toLowerCase()));
      fs.writeFileSync(file, Buffer.from(e.base64, 'base64'));
      out({ ok: true, file: path.resolve(file), bytes: e.bytes, width: e.width, height: e.height }); process.exit(0);
    }
    case 'help': case '--help': case '-h': case undefined: {
      if (rest.includes('--agent')) { out(fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8')); process.exit(0); }
      out(HELP); process.exit(cmd ? 0 : EXIT.USAGE);
    }
    default: err('unknown command: ' + cmd + '\n' + HELP); process.exit(EXIT.USAGE);
  }
}

main().catch((e) => { err(String((e && e.stack) || e)); process.exit(EXIT.FAIL); });
