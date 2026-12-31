// Key-Gateway: nimmt Modellanfragen auf 127.0.0.1 an und setzt den echten
// Arena-Key ein. Der Agent sieht nur einen Platzhalter.
import http from 'node:http';
import https from 'node:https';
import { writeFileSync } from 'node:fs';

const key = process.env.ARENA_API_KEY;
if (!key) {
  console.error('gate: ARENA_API_KEY fehlt');
  process.exit(1);
}
const port = Number(process.env.LPI_GATE_PORT || 4180);
const readyFile = process.env.LPI_GATE_READY || '/tmp/gate-ready';
const upstream = new URL(process.env.LPI_UPSTREAM || 'https://api.arena.ai');
const client = upstream.protocol === 'http:' ? http : https;
const DROP = new Set([
  'authorization', 'x-api-key', 'host', 'connection', 'keep-alive',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade',
]);

function fail(res, status, message) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { type: 'lpi_gate', message } }));
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://gate');
  } catch {
    return fail(res, 400, 'Ungültige URL');
  }
  // Nur die Modell-API, nichts anderes auf diesem Host.
  if (!url.pathname.startsWith('/v1/')) return fail(res, 403, 'Nur /v1/ ist erlaubt');

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!DROP.has(name)) headers[name] = value;
  }
  if (req.headers['x-api-key']) headers['x-api-key'] = key;
  else headers.authorization = `Bearer ${key}`;

  const out = client.request({
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port || undefined,
    method: req.method,
    path: url.pathname + url.search,
    headers,
  }, (up) => {
    // Cloudflare vor Arena hält Code im Verlauf manchmal für einen Angriff und
    // antwortet mit einer HTML-Seite, die Pi sonst roh anzeigen würde.
    if (up.headers['cf-mitigated'] === 'challenge') {
      up.resume();
      return fail(res, 403, 'Cloudflare vor der Arena-API hat diese Anfrage blockiert, vermutlich '
        + 'wegen Code im Verlauf. Mit /tree vor die letzte Ausgabe zurückgehen oder /new starten. '
        + `Ray-ID für den Arena-Support: ${up.headers['cf-ray'] || 'unbekannt'}`);
    }
    const responseHeaders = { ...up.headers };
    delete responseHeaders.connection;
    delete responseHeaders['keep-alive'];
    res.writeHead(up.statusCode, responseHeaders);
    up.on('error', () => res.destroy());
    up.pipe(res);
  });
  out.on('error', (error) => fail(res, 502, `Arena nicht erreichbar: ${error.code || 'Fehler'}`));
  res.on('close', () => { if (!res.writableFinished) out.destroy(); });
  req.pipe(out);
});

server.requestTimeout = 0; // lange Modellantworten nicht abbrechen
server.listen(port, '127.0.0.1', () => {
  writeFileSync(readyFile, 'ok');
  console.log(`gate: bereit auf 127.0.0.1:${port}`);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
