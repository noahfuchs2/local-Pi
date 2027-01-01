// Key-Gateway: nimmt Modellanfragen auf 127.0.0.1 an und setzt den echten
// Key von Arena oder OpenRouter ein. Der Agent sieht nur einen Platzhalter.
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
const arena = {
  name: 'Arena',
  key,
  upstream: new URL(process.env.LPI_UPSTREAM || 'https://api.arena.ai'),
};
const openrouter = {
  name: 'OpenRouter',
  key: process.env.OPENROUTER_API_KEY, // optional
  upstream: new URL(process.env.LPI_OPENROUTER_UPSTREAM || 'https://openrouter.ai'),
};
// Pi hängt an dieselbe baseUrl je nach API /v1/messages oder /chat/completions an.
// Erlaubt sind nur Modell-Endpunkte, keine Key-Verwaltung.
const OPENROUTER_PATH = /^\/openrouter(?:\/v1)?\/((?:chat\/completions|messages|responses|systemone|images|models|key|generation)(?:\/[\w.:~-]+)*)$/;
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
  // Nur die Modell-APIs, nichts anderes auf diesen Hosts.
  const match = OPENROUTER_PATH.exec(url.pathname);
  if (!match && !url.pathname.startsWith('/v1/')) return fail(res, 403, 'Pfad ist nicht erlaubt');
  const target = match ? openrouter : arena;
  if (!target.key) return fail(res, 403, 'Kein OpenRouter-Key. Auf dem Host: lpi setup');
  const path = match ? `/api/v1/${match[1]}` : url.pathname;
  const { name: provider, upstream } = target;
  const client = upstream.protocol === 'http:' ? http : https;

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (!DROP.has(name)) headers[name] = value;
  }
  if (req.headers['x-api-key'] && target === arena) headers['x-api-key'] = target.key;
  else headers.authorization = `Bearer ${target.key}`;

  const out = client.request({
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port || undefined,
    method: req.method,
    path: path + url.search,
    headers,
  }, (up) => {
    // Cloudflare vor der API hält Code im Verlauf manchmal für einen Angriff und
    // antwortet mit einer HTML-Seite, die Pi sonst roh anzeigen würde.
    if (up.headers['cf-mitigated'] === 'challenge') {
      up.resume();
      return fail(res, 403, `Cloudflare vor der ${provider}-API hat diese Anfrage blockiert, vermutlich `
        + 'wegen Code im Verlauf. Mit /tree vor die letzte Ausgabe zurückgehen oder /new starten. '
        + `Ray-ID für den ${provider}-Support: ${up.headers['cf-ray'] || 'unbekannt'}`);
    }
    const responseHeaders = { ...up.headers };
    delete responseHeaders.connection;
    delete responseHeaders['keep-alive'];
    res.writeHead(up.statusCode, responseHeaders);
    up.on('error', () => res.destroy());
    up.pipe(res);
  });
  out.on('error', (error) => fail(res, 502, `${provider} nicht erreichbar: ${error.code || 'Fehler'}`));
  res.on('close', () => { if (!res.writableFinished) out.destroy(); });
  req.pipe(out);
});

server.requestTimeout = 0; // lange Modellantworten nicht abbrechen
server.listen(port, '127.0.0.1', () => {
  writeFileSync(readyFile, 'ok');
  console.log(`gate: bereit auf 127.0.0.1:${port}`);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
