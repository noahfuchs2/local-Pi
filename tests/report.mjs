// Prüft den Kostenbericht mit einer nachgebauten Session: node tests/report.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPORT = new URL('../container/report.mjs', import.meta.url).pathname;
const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} statt ${expected}`);
const T0 = Date.parse('2027-01-01T10:00:00Z');
const iso = (seconds) => new Date(T0 + seconds * 1000).toISOString();

// Preise je Token wie bei Sonnet.
const usage = (cacheRead, cacheWrite, output, input = 0) => {
  const cost = { input: input * 2e-6, output: output * 1e-5, cacheRead: cacheRead * 1e-7, cacheWrite: cacheWrite * 2.5e-6 };
  cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
  return { input, output, cacheRead, cacheWrite, reasoning: output / 2, cost };
};
let parent = null;
const entries = [{ type: 'session', id: 'sitzung' }];
const add = (entry) => { entries.push({ ...entry, parentId: parent }); parent = entry.id; };
const user = (id, text) => add({ type: 'message', id, message: { role: 'user', content: text } });
const answer = (id, at, u, model = 'claude-sonnet', content = []) => add({
  type: 'message', id, timestamp: iso(at + 5),
  message: { role: 'assistant', model, responseId: `msg_${id}`, timestamp: T0 + at * 1000, thinkingLevel: 'high', usage: u, content },
});

add({ type: 'message', id: 's0', message: { role: 'system', content: '', sections: { a: 'y'.repeat(300) } } });
user('u1', '\u001b[31mHallo\u202e');
answer('a1', 0, usage(0, 10000, 100), 'claude-sonnet', [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'cat gross.txt' } }]);
add({ type: 'message', id: 't1', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'x'.repeat(8000) } });
answer('a2', 10, usage(10000, 2000, 100));
add({ type: 'usage', id: 'w1', kind: 'cache_warm', model: 'sonnet', timestamp: iso(281), usage: usage(12000, 0, 1) });
user('u2', 'weiter'); // 8 Minuten Pause, warm gehalten
answer('a3', 480, usage(12000, 200, 100));
user('u3', 'noch was'); // 20 Minuten Pause, nicht warm gehalten
answer('a4', 1680, usage(0, 12500, 100));
user('u4', 'mit Opus');
answer('a5', 1700, usage(0, 13000, 100), 'claude-opus');

const gate = (rid, id, at, u, extra) => ({
  v: 1, rid, id, ts: iso(at), via: 'openrouter', api: 'messages', model: 'claude-sonnet', status: 200, maxTokens: 128000,
  input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, reasoning: u.reasoning,
  cost: u.cost.total, promptCost: u.cost.total - u.cost.output, outputCost: u.cost.output, ...extra,
});
const ledger = [
  // Der Anbieter hat für die erste Anfrage mehr berechnet, als Pi annimmt. Er gilt.
  gate('1', 'msg_a1', 0, usage(0, 10000, 100), { cost: 0.052, promptCost: 0.05, outputCost: 0.002 }),
  gate('2', 'msg_a2', 10, usage(10000, 2000, 100)),
  gate('3', 'msg_warm', 279, usage(12000, 0, 1), { maxTokens: 1 }),
  gate('4', 'msg_a3', 480, usage(12000, 200, 100)),
  gate('5', 'msg_a4', 1680, usage(0, 12500, 100)),
  gate('6', 'msg_a5', 1700, usage(0, 13000, 100), { model: 'claude-opus' }),
  gate('7', 'msg_sub', 1800, usage(0, 0, 10, 100), { cost: 0.5, promptCost: 0.4, outputCost: 0.1 }),
  gate('7', 'msg_sub', 1800, usage(0, 0, 10, 100), { cost: 0.5 }), // doppelt eingesammelt
  { v: 1, rid: '8', ts: iso(1900), via: 'openrouter', api: 'messages', model: 'sonnet', status: 403, error: 'cloudflare', cost: null, maxTokens: 10 },
];

const data = mkdtempSync(join(tmpdir(), 'lpi-report-'));
const jsonl = (list) => list.map((x) => JSON.stringify(x)).join('\n') + '\nkaputte Zeile\n';
const put = (path, text) => { mkdirSync(join(data, path, '..'), { recursive: true }); writeFileSync(join(data, path), text); };
const run = (...args) => execFileSync(process.execPath, [REPORT, ...args], { encoding: 'utf8' });
const report = () => JSON.parse(run('--data', data, '--json'));
try {
  put('ledger/p-1/project', '/home/x/Projekt\n');
  put('ledger/p-1/main.jsonl', jsonl(ledger));
  put('sessions/p-1/main/.pi/agent/sessions/--workspace--/s.jsonl', jsonl(entries));
  symlinkSync('/dev/zero', join(data, 'sessions/p-1/main/.pi/agent/sessions/falle.jsonl'));

  const r = report();
  const cost = (name) => r.costTypes.find((c) => c.name.includes(name))?.usd ?? 0;
  near(r.total, 0.052 + 0.007 + 0.00121 + 0.0027 + 0.03225 + 0.0335 + 0.5, 'Summe');
  assert.equal(r.requests, 7);
  near(r.costTypes.reduce((n, c) => n + c.usd, 0), r.total, 'Kostenarten ergeben die Summe');
  near(r.measured, 1, 'alles gemessen');
  console.log('ok   Betrag des Anbieters gilt, nichts doppelt gezählt');

  near(cost('Sessionstart'), 0.05, 'Sessionstart');
  near(cost('Pause'), 12200 * 2.5e-6, 'Pause');
  near(cost('Modellwechsel'), Math.min(12500, 13000) * 2.5e-6, 'Modellwechsel');
  near(cost('neuer Inhalt'), (2000 + 200 + (12500 - 12200) + (13000 - 12500)) * 2.5e-6, 'neu');
  near(cost('Ohne Session'), 0.5, 'Unteragent');
  console.log('ok   Neuschreiben wird der Ursache zugeordnet');

  assert.equal(r.warming.requests, 1);
  near(r.warming.cost, 0.00121, 'Warmhalten');
  near(r.warming.saved, 12000 * 2.4e-6, 'gerettet');
  near(r.warming.net, 12000 * 2.4e-6 - 0.00121, 'netto');
  near(r.warming.missed, 12200 * 2.4e-6 - 4 * 12200 * 1e-7, 'verpasst');
  assert.deepEqual([r.warming.helped, r.warming.pauses, r.warming.returnShare], [1, 3, 2 / 3]);
  console.log('ok   Warmhalten: Kosten, Ersparnis und verpasste Gelegenheit');

  const big = r.largestContent.find((i) => i.what === 'cat gross.txt' && i.tool === 'bash');
  // 2000 neue Tokens abzüglich der 100 eigenen Ausgabe, danach dreimal mitgeschleppt.
  assert.deepEqual([big.tokens, big.reads], [1900, 3]);
  near(big.usd, 1900 * (2.5e-6 + 1e-7 + 2.5e-6 + 2.5e-6), 'Folgekosten');
  assert.ok(r.tools.some((t) => t.name === 'Modell: bash'));
  // Erste Anfrage: 10000 Tokens nach Länge auf System-Prompt und Nachricht verteilt.
  const base = r.tools.find((t) => t.name === 'Grundlast');
  assert.ok(base.tokens > 9000 && base.tokens < 10000, `Grundlast ${base.tokens}`);
  assert.deepEqual(r.errors, [{ name: 'cloudflare', count: 1 }]);
  console.log('ok   große Inhalte samt Folgekosten');

  const text = run('--data', data);
  assert.doesNotMatch(text + JSON.stringify(r), /[\u001b\u202e]|\\u001b|\\u202e/);
  assert.match(text, /Projekt\/main|\[31mHallo/);
  console.log('ok   Steuerzeichen aus Sessions erreichen das Terminal nicht');

  assert.match(text, /in 7 Anfragen\. Alles vom Anbieter gemeldet\.\n/);
  assert.match(text, /netto \$0\.03\n/);
  // Je Tabellenspalte gleich viele Nachkommastellen: Beträge zwei, je Anfrage vier.
  assert.match(text, /claude-opus +1 +\$0\.03 +\$0\.0335 /);
  assert.match(text, /Cache warm halten +<\$0\.01 /);
  assert.doesNotMatch(text, /\$-/);
  assert.match(text, /\n  Neu geschrieben: Pause +\$0\.03 /);
  assert.match(text, /\n  Cache schreiben: neuer Inhalt +<\$0\.01 /);
  assert.match(text, /- Wo es lief, hat Warmhalten netto \$0\.03 gespart\.\n/);
  assert.match(text, /- In Pausen bis 30 Min\. ohne Warmhalten wären netto weitere \$0\.02 zu sparen gewesen\.\n/);
  console.log('ok   Kopfzeile und Beträge einheitlich');

  const list = run('--data', data, '--requests');
  const lines = list.trimEnd().split('\n');
  assert.equal(lines.length, 1 + 8, 'Kopf und eine Zeile je Anfrage, auch fehlgeschlagene');
  assert.match(lines[0], /Kosten +Quelle +Session$/);
  assert.match(lines[1], /^01-01 10:00 +Agent +claude-sonnet +0 +10k +0 +100 +\$0\.0520 +gemeldet +\S*Hallo/);
  assert.match(list, /Fehler .*- +cloudflare/);
  assert.doesNotMatch(list, /[\u001b\u202e]/);
  const raw = run('--data', data, '--requests', '--json').trimEnd().split('\n').map((l) => JSON.parse(l));
  assert.equal(raw.length, 8);
  near(raw.reduce((n, x) => n + x.total, 0), r.total, 'Anfragen ergeben die Summe');
  assert.ok(raw.some((x) => x.items?.length), 'JSON behält alle Einzelheiten');
  console.log('ok   Anfragen einzeln als Tabelle und als JSON');

  // Auch mit langen Namen höchstens 120 Zeichen je Zeile.
  const long = 'anthropic/claude-sonnet-5.6-thinking';
  put('breit/ledger/p-2/main.jsonl', jsonl([
    gate('a', 'msg_lang', 0, usage(999900, 999900, 999900, 999900), { model: long, session: 'lang', cost: 123.45 }),
    { ...ledger.at(-1), rid: 'b', model: long, session: 'lang', error: 'ERR_STREAM_PREMATURE_CLOSE' },
  ]));
  put('breit/sessions/p-2/main/.pi/agent/sessions/w/s.jsonl', jsonl([
    { type: 'session', id: 'lang' },
    { type: 'message', id: 'u', message: { role: 'user', content: 'Wort '.repeat(40) } },
    { type: 'compaction', id: 'k', parentId: 'u', timestamp: iso(20), usage: usage(0, 900000, 100) },
  ]));
  const wide = run('--data', join(data, 'breit'), '--requests').trimEnd().split('\n');
  assert.equal(wide.length, 1 + 3);
  assert.match(wide.join('\n'), / claude-sonnet-5\.6 .*Wort/);
  assert.ok(Math.max(...wide.map((l) => l.length)) <= 120, `zu breit: ${Math.max(...wide.map((l) => l.length))}`);
  console.log('ok   Tabelle der Anfragen bleibt schmal');

  // lpi rm: Ursachen sichern, Volume löschen, der Bericht bleibt gleich.
  put('ledger/p-1/main.context.jsonl', run('--context', join(data, 'sessions/p-1/main')));
  assert.deepEqual(report(), r, 'Sicherung doppelt sich nicht mit der lebenden Session');
  rmSync(join(data, 'sessions'), { recursive: true });
  assert.deepEqual(report(), r);
  console.log('ok   nach lpi rm bleibt der Bericht vollständig');

  // Ohne Kostenbuch (alte Sessions) gilt, was Pi berechnet hat.
  rmSync(join(data, 'ledger/p-1/main.jsonl'));
  const old = report();
  near(old.total, 0.026 + 0.007 + 0.00121 + 0.0027 + 0.03225 + 0.0335, 'nur Sessions');
  assert.equal(old.measured, 0);
  assert.match(run('--data', data), /Anfragen\. Von Pi berechnet oder geschätzt\.\n/);
  // Fast alles gemeldet ist nicht alles: nicht auf 100 % aufrunden.
  put('ledger/p-1/main.jsonl', jsonl([gate('9', 'msg_neu', 1950, usage(0, 0, 10), { cost: 99 })]));
  assert.match(run('--data', data), /Anfragen\. 99 % vom Anbieter gemeldet, Rest von Pi berechnet oder geschätzt\.\n/);
  rmSync(join(data, 'ledger/p-1/main.jsonl'));
  console.log('ok   auch ohne Kostenbuch auswertbar');

  // Im Agenten: früheres aus dem Kostenbuch, der laufende Stand direkt vom Gate.
  put('agent/buch/main.jsonl', jsonl(ledger.slice(0, 3)));
  put('agent/home/.pi/agent/sessions/w/s.jsonl', jsonl(entries));
  const inside = JSON.parse(execFileSync(process.execPath, [REPORT, '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env, HOME: join(data, 'agent/home'), LPI_LEDGER: join(data, 'agent/buch'), LPI_TASK: 'main',
      LPI_USAGE_URL: `data:text/plain,${encodeURIComponent(jsonl(ledger.slice(3)))}`,
    },
  }));
  near(inside.total, r.total, 'wie auf dem Host');
  near(inside.measured, 1, 'alles gemessen');
  console.log('ok   im Agenten dieselben Zahlen');
} finally {
  rmSync(data, { recursive: true, force: true });
}
