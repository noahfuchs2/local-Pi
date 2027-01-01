// Key-Gateway: nimmt Modellanfragen auf 127.0.0.1 an und setzt den echten
// Key von Arena oder OpenRouter ein. Der Agent sieht nur einen Platzhalter.
// Nebenbei führt es das Kostenbuch: je Modellanfrage eine Zeile "lpi-usage {…}".
import http from 'node:http';
import https from 'node:https';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createMeter } from './usage.mjs';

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
  'accept-encoding', // komprimierte Antworten könnte das Kostenbuch nicht lesen
]);
// Anfragen, die Geld kosten.
const METERED = /\/(messages|chat\/completions|responses|images|systemone)$/;
const MAX_BODY = 16 * 1024 * 1024; // das Gate hat nur 256 MB
const records = []; // dieser Lauf, für den Bericht im Agenten (GET /lpi/usage)

// Beginnt eine Zeile fürs Kostenbuch. Die Zahlen stammen aus der Antwort des
// Anbieters, aus der Anfrage nur Modell, Session und Antwortlänge.
function meterRequest(req, res, path, via) {
  const started = Date.now();
  const body = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size <= MAX_BODY) body.push(chunk);
  });
  let meter = null;
  let status = 502;
  let failure = null;
  const book = () => {
    let request = {};
    try {
      if (size <= MAX_BODY) request = JSON.parse(Buffer.concat(body)) ?? {};
    } catch { /* keine JSON-Anfrage */ }
    const result = meter ? meter.result() : { cost: null };
    const text = (value) => (typeof value === 'string' ? value.slice(0, 100) : null);
    const session = req.headers['x-session-id'] ?? req.headers.session_id ?? req.headers['x-session-affinity'];
    const entry = {
      v: 1,
      rid: randomUUID(),
      ts: new Date(started).toISOString(),
      ms: Date.now() - started,
      via,
      api: METERED.exec(path)[1].replace('chat/completions', 'chat'),
      ...result,
      model: text(request.model) ?? text(result.model),
      session: text(session),
      status,
      ...(failure && { error: failure }),
      ...(!res.writableFinished && { aborted: true }),
      // Sehr kleine Werte kennzeichnen die Anfragen, die nur den Cache warm halten.
      maxTokens: request.max_tokens ?? request.max_completion_tokens ?? request.max_output_tokens ?? null,
    };
    records.push(entry);
    if (records.length > 5000) records.shift();
    process.stdout.write(`lpi-usage ${JSON.stringify(entry)}\n`);
  };
  res.on('close', () => {
    // Das Kostenbuch darf das Gate nie zum Absturz bringen.
    try {
      book();
    } catch (error) {
      console.error(`gate: Anfrage nicht verbucht: ${error.message}`);
    }
  });
  return (code, headers, error) => {
    status = code;
    failure = error ?? null;
    if (headers) meter = createMeter(String(headers['content-type']).includes('event-stream'));
    return meter;
  };
}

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
  if (req.method === 'GET' && url.pathname === '/lpi/usage') {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    return res.end(records.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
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

  const metered = req.method === 'POST' && METERED.test(path)
    ? meterRequest(req, res, path, target === arena ? 'arena' : 'openrouter') : null;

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
      metered?.(403, null, 'cloudflare');
      return fail(res, 403, `Cloudflare vor der ${provider}-API hat diese Anfrage blockiert, vermutlich `
        + 'wegen Code im Verlauf. Mit /tree vor die letzte Ausgabe zurückgehen oder /new starten. '
        + `Ray-ID für den ${provider}-Support: ${up.headers['cf-ray'] || 'unbekannt'}`);
    }
    const responseHeaders = { ...up.headers };
    delete responseHeaders.connection;
    delete responseHeaders['keep-alive'];
    res.writeHead(up.statusCode, responseHeaders);
    up.on('error', () => res.destroy());
    const meter = metered?.(up.statusCode, up.headers);
    if (meter) up.on('data', (chunk) => meter.push(chunk));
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
