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
// Antworten in den drei Formaten, mit den Feldern, die Arena und OpenRouter liefern.
const sse = (...events) => events.map((data) => `event: x\ndata: ${JSON.stringify(data)}\n\n`).join('');
const cost = (total, prompt) => ({
  cost: total, cost_details: { upstream_inference_prompt_cost: prompt, upstream_inference_completions_cost: total - prompt },
});
const samples = {
  messages: sse(
    { type: 'message_start', message: { id: 'msg_1', model: 'claude', provider: 'AWS', usage: { input_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 1, cache_creation: { ephemeral_1h_input_tokens: 0 } } } },
    { type: 'content_block_delta', delta: { text: 'data: {"usage":{"cost":99}}' } },
    { type: 'message_delta', usage: { output_tokens: 50, output_tokens_details: { thinking_tokens: 30 }, ...cost(0.5, 0.2) } },
  ),
  'chat/completions': sse(
    { id: 'gen-1', model: 'glm', choices: [] },
    { id: 'gen-1', model: 'glm', choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 7 }, ...cost(0.25, 0.125) } },
  ),
  responses: sse(
    { type: 'response.completed', response: { id: 'resp_1', model: 'gpt', usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 80 }, output_tokens_details: { reasoning_tokens: 0 }, ...cost(0.125, 0.0625) } } },
  ),
};
let encoding;
const openrouter = http.createServer((req, res) => {
  req.resume();
  encoding = req.headers['accept-encoding'] ?? encoding;
  const name = /^\/api\/v1\/(.*?)\?sample$/.exec(req.url)?.[1];
  if (name) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // In kleinen Stücken, damit Zeilen zerteilt ankommen.
    for (let i = 0; i < samples[name].length; i += 7) res.write(samples[name].slice(i, i + 7));
    return res.end();
  }
  if (req.url === '/api/v1/messages?hang') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.write(sse({ type: 'message_start', message: { id: 'msg_hang', usage: { input_tokens: 9 } } }));
  }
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
let log = '';
gate.stdout.on('data', (chunk) => { log += chunk; });
const booked = () => log.split('\n').filter((l) => l.startsWith('lpi-usage ')).map((l) => JSON.parse(l.slice(10)));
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

  const before = booked().length;
  for (const name of Object.keys(samples)) {
    const res = await fetch(`http://127.0.0.1:${port}/openrouter/${name}?sample`, {
      method: 'POST', headers: { 'x-session-id': 'sitzung', 'accept-encoding': 'gzip' },
      body: JSON.stringify({ model: `anbieter/${name}`, max_tokens: 1 }),
    });
    assert.equal(await res.text(), samples[name], 'Antwort bleibt unverändert');
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  const [anthropic, chat, responses] = booked().slice(before);
  const pick = (r) => [r.api, r.model, r.id, r.input, r.cacheRead, r.cacheWrite, r.output, r.reasoning, r.cost, r.promptCost];
  assert.deepEqual(pick(anthropic), ['messages', 'anbieter/messages', 'msg_1', 4, 100, 20, 50, 30, 0.5, 0.2]);
  assert.deepEqual(pick(chat), ['chat', 'anbieter/chat/completions', 'gen-1', 10, 60, 30, 10, 7, 0.25, 0.125]);
  assert.deepEqual(pick(responses), ['responses', 'anbieter/responses', 'resp_1', 20, 80, 0, 5, 0, 0.125, 0.0625]);
  assert.deepEqual([anthropic.via, anthropic.host, anthropic.session, anthropic.maxTokens, anthropic.status],
    ['openrouter', 'AWS', 'sitzung', 1, 200]);
  assert.equal(encoding, undefined);
  console.log('ok   Kostenbuch liest alle drei Antwortformate');

  const abort = new AbortController();
  const hanging = await fetch(`http://127.0.0.1:${port}/openrouter/messages?hang`, { method: 'POST', body: '{}', signal: abort.signal });
  await hanging.body.getReader().read();
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const cut = booked().at(-1);
  assert.deepEqual([cut.id, cut.input, cut.cost, cut.aborted], ['msg_hang', 9, null, true]);
  console.log('ok   abgebrochene Anfragen werden auch verbucht');

  const blockedEntry = booked().find((r) => r.error === 'cloudflare');
  assert.equal(blockedEntry, undefined, '/v1/blocked ist keine Modellanfrage');
  await post('/v1/messages');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([booked().at(-1).via, booked().at(-1).status, booked().at(-1).cost], ['arena', 403, null]);
  const count = booked().length;
  await fetch(`http://127.0.0.1:${port}/openrouter/key`);
  const live = (await (await fetch(`http://127.0.0.1:${port}/lpi/usage`)).text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(live, booked());
  assert.equal(live.length, count, 'Abfragen ohne Kosten werden nicht verbucht');
  console.log('ok   laufender Stand ist im Agenten abfragbar');
} finally {
  gate.kill();
  upstream.close();
  openrouter.close();
}
