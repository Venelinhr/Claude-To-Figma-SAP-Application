'use strict';
// Small HTTP client used by the figlink CLI (and tests).
const http = require('http');
const fs = require('fs');
const path = require('path');
const { homeDir, BASE_PORT, PORT_COUNT } = require('./server');

function request(port, method, urlPath, { body, token, timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, timeout }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const t = Buffer.concat(parts).toString('utf8');
        let json = null;
        try { json = t ? JSON.parse(t) : null; } catch (e) { json = { raw: t }; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function readToken(home) {
  try { return fs.readFileSync(path.join(home || homeDir(), 'cli-token'), 'utf8').trim(); } catch (e) { return null; }
}

// Returns {port, health} or null when no bridge answers.
async function findBridge(home) {
  const h = home || homeDir();
  const ports = [];
  try { ports.push(Number(fs.readFileSync(path.join(h, 'port'), 'utf8'))); } catch (e) { /* none */ }
  // an isolated home (tests, FIGLINK_HOME) only trusts its own port file, never other bridges on the machine
  if (!process.env.FIGLINK_HOME) for (let i = 0; i < PORT_COUNT; i++) if (!ports.includes(BASE_PORT + i)) ports.push(BASE_PORT + i);
  for (const port of ports) {
    if (!port) continue;
    try {
      const r = await request(port, 'GET', '/health', { timeout: 700 });
      if (r.status === 200 && r.json && r.json.name === 'figlink') return { port, health: r.json };
    } catch (e) { /* next */ }
  }
  return null;
}

module.exports = { request, readToken, findBridge };
