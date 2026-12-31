// Prüft das Gate gegen einen nachgebauten Arena-Server: node tests/gate.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';

const upstream = http.createServer((req, res) => {
  req.resume();
  if (req.url === '/v1/blocked') {
    res.writeHead(403, { 'content-type': 'text/html', 'cf-mitigated': 'challenge', 'cf-ray': 'abc-FRA' });
    return res.end('<!DOCTYPE html><title>Just a moment...</title>');
  }
  res.writeHead(403, { 'content-type': 'application/json' });
  res.end('{"error":"echt"}');
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');

const port = 20000 + (process.pid % 20000);
const gate = spawn(process.execPath, [new URL('../container/gate.mjs', import.meta.url).pathname], {
  env: {
    ...process.env, ARENA_API_KEY: 'test', LPI_GATE_PORT: String(port), LPI_GATE_READY: '/dev/null',
    LPI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
  },
  stdio: ['ignore', 'pipe', 'inherit'],
});
try {
  await once(gate.stdout, 'data');
  const post = (path) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: '{}' });

  const blocked = await post('/v1/blocked');
  const text = await blocked.text();
  assert.equal(blocked.status, 403);
  assert.doesNotMatch(text, /<!DOCTYPE/);
  assert.match(JSON.parse(text).error.message, /Cloudflare.*\/tree.*abc-FRA/);
  console.log('ok   Cloudflare-Block wird verständlich gemeldet');

  const other = await post('/v1/other');
  assert.equal(other.status, 403);
  assert.equal(await other.text(), '{"error":"echt"}');
  console.log('ok   andere Fehler bleiben unverändert');
} finally {
  gate.kill();
  upstream.close();
}
