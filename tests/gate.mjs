// Prüft das Gate gegen nachgebaute Server von Arena und OpenRouter: node tests/gate.mjs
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
const openrouter = http.createServer((req, res) => {
  req.resume();
  res.end(JSON.stringify({ url: req.url, auth: req.headers.authorization, apiKey: req.headers['x-api-key'] }));
});
for (const server of [upstream, openrouter]) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
}

const port = 20000 + (process.pid % 20000);
const gate = spawn(process.execPath, [new URL('../container/gate.mjs', import.meta.url).pathname], {
  env: {
    ...process.env, ARENA_API_KEY: 'test', OPENROUTER_API_KEY: 'or-test',
    LPI_GATE_PORT: String(port), LPI_GATE_READY: '/dev/null',
    LPI_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
    LPI_OPENROUTER_UPSTREAM: `http://127.0.0.1:${openrouter.address().port}`,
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

  // Pi hängt je nach API /v1/messages oder /chat/completions an dieselbe baseUrl.
  for (const [path, target] of [
    ['/openrouter/v1/messages?beta=true', '/api/v1/messages?beta=true'],
    ['/openrouter/chat/completions', '/api/v1/chat/completions'],
    ['/openrouter/images', '/api/v1/images'],
    ['/openrouter/systemone', '/api/v1/systemone'],
    ['/openrouter/key', '/api/v1/key'],
  ]) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', body: '{}', headers: { 'x-api-key': 'platzhalter', authorization: 'Bearer platzhalter' },
    });
    assert.deepEqual(await res.json(), { url: target, auth: 'Bearer or-test' }, path);
  }
  console.log('ok   OpenRouter bekommt nur seinen Key, auf dem passenden Pfad');

  for (const path of ['/openrouter/keys', '/openrouter/v1/auth/keys', '/openrouter/%6Beys', '/openrouter/../admin']) {
    assert.equal((await post(path)).status, 403, path);
  }
  console.log('ok   Key-Verwaltung und andere Pfade bleiben gesperrt');
} finally {
  gate.kill();
  upstream.close();
  openrouter.close();
}
