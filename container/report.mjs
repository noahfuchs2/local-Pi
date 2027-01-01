// Kostenbericht für lpi. Verbindet das Kostenbuch des Gates (was hat es gekostet,
// vom Anbieter gemeldet) mit den Pi-Sessions (warum).
//
//   report.mjs [--days N] [--task NAME] [--requests] [--json]   im Agenten
//   report.mjs --data DIR […]                     auf dem Host: DIR/ledger, DIR/live, DIR/sessions/ID/TASK
//   report.mjs --context HOME                     Ursachen sichern, bevor lpi rm die Sessions löscht
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';

const TTL = 5 * 60_000; // so lange hält ein Cache ohne Warmhalten
const HORIZON = 30 * 60_000; // so lange hält Pi ihn höchstens warm
const PARTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const CAUSES = {
  new: 'neuer Inhalt',
  start: 'Sessionstart',
  pause: 'Pause',
  model: 'Modellwechsel',
  compact: 'Zusammenfassung',
  level: 'Thinking-Stufe',
  unknown: 'Ursache unbekannt',
};

// Alles aus Sessions stammt vom Agenten und darf das Terminal nicht steuern.
const clean = (value, max = 80) => String(value ?? '')
  .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);
const sum = (list, value) => list.reduce((total, item) => total + value(item), 0);
const promptOf = (u) => u.input + u.cacheRead + u.cacheWrite;
const tokensOf = (u) => ({
  input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead),
  cacheWrite: num(u.cacheWrite), reasoning: num(u.reasoning),
});

// --- Dateien -------------------------------------------------------------------
// Nur echte Dateien: Im Volume des Agenten könnten Links oder Pipes liegen.
function files(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) return files(path);
    return stat.isFile() && stat.size < 256 * 1024 * 1024 ? [path] : [];
  });
}

const parseLines = (text) => text.split('\n').flatMap((line) => {
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' ? [value] : [];
  } catch {
    return [];
  }
});
const readLines = (path) => parseLines(readFileSync(path, 'utf8'));

// --- Sessions: warum -------------------------------------------------------------
const textOf = (content) => (Array.isArray(content)
  ? content.map((c) => (c?.type === 'text' ? c.text : '')).join(' ') : String(content ?? ''));
const sizeOf = (content) => (Array.isArray(content)
  ? sum(content, (c) => (c?.type === 'image' ? 6000 : String(c?.text ?? '').length)) : String(content ?? '').length);
const describe = (args) => args?.command ?? args?.path
  ?? Object.values(args ?? {}).find((v) => typeof v === 'string') ?? '';

// Macht aus einer Session-Datei eine Liste von Anfragen mit allem, was sie erklärt.
function sessionFacts(entries) {
  const session = clean(entries.find((e) => e.type === 'session')?.id, 40);
  const byId = new Map(entries.filter((e) => typeof e.id === 'string').map((e) => [e.id, e]));
  const title = clean(textOf(entries.find((e) => e.message?.role === 'user')?.message.content), 50);
  const isRequest = (e) => e?.type === 'message' && e.message?.role === 'assistant' && e.message.usage
    && promptOf(tokensOf(e.message.usage)) + num(e.message.usage.output) > 0;
  function* ancestors(entry) {
    const seen = new Set();
    for (let e = byId.get(entry.parentId); e && !seen.has(e.id); e = byId.get(e.parentId)) {
      seen.add(e.id);
      yield e;
    }
  }

  const facts = [];
  const requests = new Map();
  const prices = new Map(); // Modell → $ je Token, wie Pi sie berechnet hat
  let lastModel = '';
  for (const e of entries) {
    const usage = e.message?.usage ?? e.usage;
    if (!usage) continue;
    const u = tokensOf(usage);
    const c = Object.fromEntries([...PARTS, 'total'].map((p) => [p, num(usage.cost?.[p])]));
    const base = { session, title, entry: clean(e.id, 40), usage: u, cost: c };

    if (!isRequest(e)) {
      if (!['usage', 'compaction', 'branch_summary'].includes(e.type)) continue;
      const kind = e.type !== 'usage' ? 'summary' : e.kind === 'cache_warm' ? 'warm' : 'other';
      facts.push({ ...base, kind, ts: Date.parse(e.timestamp) || 0, model: clean(e.model) || lastModel });
      continue;
    }

    const m = e.message;
    const model = clean(m.model);
    lastModel = model;
    const between = [];
    const warms = [];
    let fixed = 0; // Zeichen von System-Prompt und Werkzeugbeschreibungen
    let previous = null;
    let compacted = false;
    for (const a of ancestors(e)) {
      if (isRequest(a)) { previous = a; break; }
      if (a.type === 'compaction') compacted = true;
      if (a.type === 'usage' && a.kind === 'cache_warm') warms.push(clean(a.id, 40));
      if (a.message?.role === 'toolResult' || a.message?.role === 'user') between.push(a.message);
      if (a.message?.role === 'system') {
        const { content, sections, toolsAdded } = a.message;
        fixed += JSON.stringify([content, sections, toolsAdded]).length;
      }
    }
    const before = previous && tokensOf(previous.message.usage);
    const prev = previous && {
      prompt: promptOf(before), model: clean(previous.message.model),
      level: clean(previous.message.thinkingLevel, 10), ts: num(previous.message.timestamp),
    };

    const calls = new Map((previous?.message.content ?? []).filter((x) => x?.type === 'toolCall')
      .map((x) => [x.id, x.arguments]));
    const items = between.map((x) => (x.role === 'user'
      ? { tool: 'Deine Nachricht', what: clean(textOf(x.content), 60), chars: sizeOf(x.content) }
      : { tool: clean(x.toolName, 30), what: clean(describe(calls.get(x.toolCallId)), 60), chars: sizeOf(x.content) }));
    // Wie viele Tokens neu dazukamen, sagt der Anbieter. Verteilt wird nach Länge.
    const chars = sum(items, (i) => i.chars);
    let added = prev ? promptOf(u) - prev.prompt - before.output : 0;
    if (!(added > 0 && added <= chars)) added = chars / 4;
    for (const item of items) item.tokens = chars ? (added * item.chars) / chars : 0;
    // Auch die eigene Antwort bleibt im Kontext, etwa eine komplett geschriebene Datei.
    if (before && before.output > before.reasoning) {
      const [call] = (previous.message.content ?? []).filter((x) => x?.type === 'toolCall')
        .sort((a, b) => JSON.stringify(b.arguments ?? '').length - JSON.stringify(a.arguments ?? '').length);
      items.push({
        tool: call ? `Modell: ${clean(call.name, 20)}` : 'Modell: Antwort',
        what: clean(call ? describe(call.arguments) : textOf(previous.message.content), 60),
        tokens: before.output - before.reasoning,
      });
    }
    if (!prev) {
      // Bei der ersten Anfrage ist die ganze Eingabe neu: nach Länge aufteilen.
      if (fixed) for (const item of items) item.tokens = (promptOf(u) * item.chars) / (chars + fixed);
      items.push({ tool: 'Grundlast', what: 'System-Prompt und Werkzeugbeschreibungen',
        tokens: Math.max(0, promptOf(u) - sum(items, (i) => i.tokens)) });
    }

    const price = { ...prices.get(model) };
    for (const p of PARTS) if (u[p] && c[p]) price[p] = c[p] / u[p];
    prices.set(model, price);
    const write = price.cacheWrite ?? price.input ?? 0;
    const read = price.cacheRead ?? 0;
    for (const item of items) Object.assign(item, { reads: 0, usd: item.tokens * write });

    // Was schon im Kontext steht, wird mit dieser Anfrage erneut gelesen oder geschrieben.
    const rewritten = prev && u.cacheRead < prev.prompt / 2;
    let keptFrom = null;
    for (const a of ancestors(e)) {
      for (const item of requests.get(a.id)?.items ?? []) {
        item.reads += 1;
        item.usd += item.tokens * (rewritten ? write : read);
      }
      if (a.type === 'compaction') keptFrom ??= a.firstKeptEntryId;
      if (keptFrom && a.id === keptFrom) break;
    }

    const fact = {
      ...base, kind: 'agent', ts: num(m.timestamp), model, id: clean(m.responseId, 100) || null,
      level: clean(m.thinkingLevel, 10), prev, compacted, warms, items, price: { write, read }, last: true,
    };
    requests.set(e.id, fact);
    if (previous && requests.has(previous.id)) requests.get(previous.id).last = false;
    facts.push(fact);
  }
  return facts;
}

// --- Zusammenführen ------------------------------------------------------------
const sameTokens = (a, b) => PARTS.every((p) => num(a[p]) === num(b[p]));
const isWarm = (l) => l.maxTokens !== null && l.maxTokens <= (l.api === 'responses' ? 16 : 1);

// Teilt den tatsächlichen Betrag auf die Kostenarten auf, im Verhältnis von Pis Preisen.
function split(total, base, promptCost, outputCost) {
  const parts = Object.fromEntries(PARTS.map((p) => [p, num(base[p])]));
  const scale = (names, target) => {
    const now = sum(names, (p) => parts[p]);
    for (const p of names) parts[p] = now ? (parts[p] * target) / now : 0;
    if (!now) parts[names[0]] = target;
  };
  if (Number.isFinite(promptCost) && Number.isFinite(outputCost)
    && Math.abs(promptCost + outputCost - total) <= total * 0.001) {
    scale(['input', 'cacheRead', 'cacheWrite'], promptCost);
    scale(['output'], outputCost);
  } else {
    scale(PARTS, total);
  }
  return parts;
}

function merge(ledger, facts) {
  const unique = (list, key) => [...new Map(list.map((item) => [key(item), item])).values()];
  ledger = unique(ledger, (l) => l.rid);
  // Geforkte Sessions enthalten Kopien, gesicherte Ursachen doppeln lebende Sessions.
  facts = unique(facts, (f) => f.id || `${f.entry}@${f.ts}`);

  const prices = new Map();
  for (const f of facts) {
    const price = prices.get(f.model) ?? {};
    for (const p of PARTS) if (f.usage[p] && f.cost[p]) price[p] = f.cost[p] / f.usage[p];
    prices.set(f.model, price);
  }
  const estimate = (model, usage) => Object.fromEntries(
    PARTS.map((p) => [p, num(usage[p]) * num(prices.get(model)?.[p])]));

  const byId = new Map(ledger.filter((l) => l.id).map((l) => [l.id, l]));
  const used = new Set();
  const fromLedger = (record, l) => {
    used.add(l);
    const usage = l.input === undefined ? record.usage : tokensOf(l);
    // Ohne gemeldeten Betrag (Abbruch) wird aus den Tokens geschätzt.
    const guess = record.cost.total || sum(PARTS, (p) => estimate(record.model, usage)[p]);
    const total = Number.isFinite(l.cost) ? num(l.cost) : guess;
    const base = sum(PARTS, (p) => num(record.cost[p])) ? record.cost : estimate(record.model, usage);
    return {
      ...record, usage, total, parts: split(total, base, l.promptCost, l.outputCost),
      source: Number.isFinite(l.cost) ? 'gate' : 'estimate', via: l.via, host: clean(l.host, 30),
    };
  };
  const fromSession = (f) => ({ ...f, total: f.cost.total, parts: split(f.cost.total, f.cost), source: 'pi' });

  const records = facts.filter((f) => f.id && byId.has(f.id)).map((f) => fromLedger(f, byId.get(f.id)));
  for (const f of facts.filter((x) => !(x.id && byId.has(x.id)))) {
    // Warmhalten und Zusammenfassen haben in der Session keine Antwort-ID.
    const match = f.kind !== 'agent' && ledger.find((l) => !used.has(l) && sameTokens(l, f.usage)
      && Math.abs(Date.parse(l.ts) - f.ts) < 10 * 60_000 && l.project === f.project && l.task === f.task);
    records.push(match ? fromLedger(f, match) : fromSession(f));
  }
  const titles = new Map(facts.map((f) => [f.session, f.title]));
  for (const l of ledger.filter((x) => !used.has(x))) {
    const failed = !Number.isFinite(l.cost) && !promptOf(tokensOf(l));
    const session = clean(l.session, 40);
    records.push(fromLedger({
      kind: failed ? 'error' : isWarm(l) ? 'warm' : 'other', session, title: titles.get(session) ?? '',
      ts: Date.parse(l.ts) || 0, model: clean(l.model), project: l.project, task: l.task,
      usage: tokensOf(l), cost: { total: 0 }, error: clean(l.error ?? l.status, 20),
    }, l));
  }
  return records.sort((a, b) => a.ts - b.ts);
}

// --- Auswerten -------------------------------------------------------------------
function group(records, key, extend) {
  const groups = new Map();
  for (const r of records) {
    const name = key(r);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(r);
  }
  return [...groups].map(([name, list]) => {
    const prompt = sum(list, (r) => promptOf(r.usage));
    return {
      name, requests: list.length, usd: sum(list, (r) => r.total),
      cacheHit: prompt ? sum(list, (r) => r.usage.cacheRead) / prompt : 0,
      outputTokens: sum(list, (r) => r.usage.output),
      ...extend?.(list),
    };
  });
}

function analyze(all, now = Date.now(), since = 0) {
  const records = all.filter((r) => r.ts >= since);
  const billed = records.filter((r) => r.kind !== 'error');
  const agent = billed.filter((r) => r.kind === 'agent');
  const total = sum(billed, (r) => r.total);

  const causes = new Map(Object.keys(CAUSES).map((name) => [name, { usd: 0, count: 0, tokens: 0 }]));
  const warmEntries = new Map(all.filter((r) => r.kind === 'warm' && r.entry).map((r) => [r.entry, r]));
  const warming = { requests: 0, cost: 0, saved: 0, helped: 0, missed: 0 };
  const pauses = { total: 0, returned: 0 };
  for (const r of agent) {
    const write = r.parts.cacheWrite + r.parts.input;
    const uncached = r.usage.cacheWrite + r.usage.input;
    let cause = 'start';
    let lost = uncached;
    const gap = r.prev ? r.ts - r.prev.ts : 0;
    const spread = Math.max(0, (r.price?.write ?? 0) - (r.price?.read ?? 0));
    if (r.prev) {
      // Was zuvor im Cache war und jetzt nicht daraus gelesen wurde.
      lost = Math.max(0, Math.min(r.prev.prompt, promptOf(r.usage)) - r.usage.cacheRead);
      cause = 'new';
      if (lost > Math.max(2048, r.prev.prompt * 0.1)) {
        const warmed = r.warms.map((id) => warmEntries.get(id)?.ts ?? 0);
        cause = r.compacted ? 'compact' : r.prev.model !== r.model ? 'model'
          : r.ts - Math.max(r.prev.ts, ...warmed) > TTL ? 'pause'
            : r.prev.level !== r.level ? 'level' : 'unknown';
      } else {
        lost = 0;
      }
      if (gap > TTL && r.warms.length) {
        const kept = Math.min(r.usage.cacheRead, r.prev.prompt);
        warming.saved += kept * spread;
        if (kept > r.prev.prompt / 2) warming.helped += 1;
      }
      // Nur für Claude ist bekannt, wie lange der Cache hält und dass Auffrischen wirkt.
      if (cause === 'pause' && !r.warms.length && gap <= HORIZON && r.model.includes('claude')) {
        const refreshes = Math.floor(gap / (TTL * 0.9));
        warming.missed += Math.max(0, lost * spread - refreshes * r.prev.prompt * (r.price?.read ?? 0));
      }
      if (gap > TTL && r.items.some((i) => i.tool === 'Deine Nachricht')) {
        pauses.total += 1;
        if (gap <= HORIZON) pauses.returned += 1;
      }
    }
    // Eine Pause, nach der nichts mehr kam, ist eine ohne Rückkehr.
    if (r.last && now - r.ts > HORIZON) pauses.total += 1;
    const share = uncached ? Math.min(1, lost / uncached) : 0;
    const bucket = causes.get(cause);
    bucket.usd += write * share;
    if (lost && cause !== 'new') { bucket.count += 1; bucket.tokens += lost; }
    causes.get('new').usd += write * (1 - share);
  }
  const warm = billed.filter((r) => r.kind === 'warm');
  warming.requests = warm.length;
  warming.cost = sum(warm, (r) => r.total);
  warming.net = warming.saved - warming.cost;

  const thinking = sum(agent, (r) => (r.usage.output ? (r.parts.output * r.usage.reasoning) / r.usage.output : 0));
  const ofKind = (kind) => sum(billed.filter((r) => r.kind === kind), (r) => r.total);
  const costTypes = [
    ...[...causes].map(([name, c]) => ({
      name: `${name === 'new' || name === 'start' ? 'Cache schreiben' : 'Neu geschrieben'}: ${CAUSES[name]}`, usd: c.usd,
    })),
    { name: 'Cache lesen', usd: sum(agent, (r) => r.parts.cacheRead) },
    { name: 'Ausgabe: Nachdenken', usd: thinking },
    { name: 'Ausgabe: Antworten und Werkzeugaufrufe', usd: sum(agent, (r) => r.parts.output) - thinking },
    { name: 'Cache warm halten', usd: warming.cost },
    { name: 'Zusammenfassen (compact, tree)', usd: ofKind('summary') },
    { name: 'Ohne Session (Unteragenten, direkte Aufrufe)', usd: ofKind('other') },
  ].filter((c) => c.usd > 0.00005);

  const items = agent.flatMap((r) => r.items.map((i) => ({ ...i, title: r.title })));
  const tools = [...group(items.map((i) => ({ ...i, total: i.usd, usage: { ...tokensOf({}), output: 0 } })), (i) => i.tool,
    (list) => ({ tokens: Math.round(sum(list, (i) => i.tokens)) }))]
    .map(({ name, requests, usd, tokens }) => ({ name, count: requests, tokens, usd }));
  const sessions = group(billed.filter((r) => r.session), (r) => r.session, (list) => ({
    title: list.find((r) => r.title)?.title ?? '',
    start: new Date(list[0].ts).toISOString(),
    task: `${list[0].project}/${list[0].task}`,
    models: [...new Set(list.filter((r) => r.kind === 'agent').map((r) => r.model))],
    maxContext: Math.max(0, ...list.filter((r) => r.kind === 'agent').map((r) => promptOf(r.usage))),
  }));

  const result = {
    from: billed[0] && new Date(billed[0].ts).toISOString(),
    to: billed.length ? new Date(billed.at(-1).ts).toISOString() : undefined,
    total,
    requests: billed.length,
    measured: total ? sum(billed.filter((r) => r.source === 'gate'), (r) => r.total) / total : 0,
    costTypes,
    models: group(billed, (r) => r.model || '?'),
    days: group(billed, (r) => new Date(r.ts).toISOString().slice(0, 10)),
    tasks: group(billed, (r) => `${r.project}/${r.task}`),
    thinkingLevels: group(agent, (r) => r.level || '?'),
    sessions: sessions.sort((a, b) => b.usd - a.usd),
    cacheLosses: [...causes].filter(([name, c]) => name !== 'new' && c.count)
      .map(([name, c]) => ({ name: CAUSES[name], ...c })),
    warming: {
      ...warming,
      pauses: pauses.total,
      returnShare: pauses.total ? pauses.returned / pauses.total : null,
    },
    largestContent: items.sort((a, b) => b.usd - a.usd).slice(0, 10)
      .map(({ tool, what, tokens, reads, usd, title }) => ({ tool, what, tokens: Math.round(tokens), reads, usd, title })),
    tools: tools.sort((a, b) => b.usd - a.usd),
    errors: group(records.filter((r) => r.kind === 'error'), (r) => r.error || '?')
      .map(({ name, requests }) => ({ name, count: requests })),
  };
  result.findings = findings(result, causes);
  return result;
}

// Feste Nachkommastellen, damit Beträge in einer Spalte vergleichbar sind.
function usd(value, digits = 2) {
  const least = 10 ** -digits;
  const sign = value < 0 ? '-' : '';
  if (value && Math.abs(value) < least) return `${sign ? '>' : '<'}${sign}$${least.toFixed(digits)}`;
  return `${sign}$${Math.abs(value).toFixed(digits)}`;
}
const percent = (value) => `${Math.round(value * 100)} %`;
const kilo = (value) => (value >= 1000 ? `${Math.round(value / 100) / 10}k` : String(Math.round(value)));

// Nur Aussagen, die direkt aus den Zahlen folgen.
function findings(r, causes) {
  const out = [];
  const notable = (value) => value > Math.max(0.05, r.total * 0.05);
  const pause = causes.get('pause').usd;
  if (notable(pause)) out.push(`${usd(pause)} (${percent(pause / r.total)}) gingen in Caches, die während Pausen abliefen.`);
  if (r.warming.requests) {
    out.push(r.warming.net >= 0 ? `Wo es lief, hat Warmhalten netto ${usd(r.warming.net)} gespart.`
      : `Wo es lief, hat Warmhalten bisher ${usd(-r.warming.net)} mehr gekostet als gespart.`);
  }
  if (r.warming.missed > 0.01) {
    out.push(`In Pausen bis 30 Min. ohne Warmhalten wären netto ${r.warming.requests ? 'weitere ' : 'etwa '}`
      + `${usd(r.warming.missed)} zu sparen gewesen.`);
  }
  const model = causes.get('model').usd;
  if (notable(model)) out.push(`${usd(model)} durch Modellwechsel mitten in Sessions. Das Modell zusammen mit /new wechseln.`);
  const unknown = causes.get('unknown').usd;
  if (notable(unknown)) out.push(`${usd(unknown)} neu geschrieben ohne erkennbare Ursache. Prüfen, ob der Anbieter den Cache verliert.`);
  const read = r.costTypes.find((c) => c.name === 'Cache lesen')?.usd ?? 0;
  if (read > r.total * 0.3) out.push(`${percent(read / r.total)} sind Cache lesen: lange Sessions früher mit /new oder /compact kürzen.`);
  const [top] = r.largestContent.filter((i) => i.tool !== 'Grundlast');
  if (top && notable(top.usd)) out.push(`Teuerster Einzelinhalt: ${top.tool} „${top.what}“ mit ${usd(top.usd)}.`);
  return out;
}

// --- Ausgabe ---------------------------------------------------------------------
function align(cells, left = [0]) { // left: linksbündige Spalten
  const width = cells[0].map((_, i) => cells.reduce((max, row) => Math.max(max, String(row[i]).length), 0));
  return cells.map((row) => row.map((cell, i) => (left.includes(i)
    ? String(cell).padEnd(width[i]) : String(cell).padStart(width[i]))).join('  ').trimEnd());
}

function table(title, head, rows) {
  if (!rows.length) return '';
  return `\n${title}\n${align([head, ...rows]).map((line) => `  ${line}`).join('\n')}\n`;
}

const KINDS = { agent: 'Agent', warm: 'Warmhalten', summary: 'Compact', other: 'Ohne Session' };
const SOURCES = { gate: 'gemeldet', pi: 'berechnet', estimate: 'geschätzt' };

function renderRequests(records) {
  if (!records.length) return 'Noch keine Kosten erfasst.\n';
  const many = new Set(records.map((r) => `${r.project}/${r.task}`)).size > 1;
  const rows = records.map((r) => {
    const failed = r.kind === 'error';
    // Höchstens 120 Zeichen je Zeile, bei mehreren Projekten kommt deren Name dazu.
    return [
      new Date(r.ts).toISOString().slice(5, 16).replace('T', ' '),
      failed ? 'Fehler' : KINDS[r.kind] ?? clean(r.kind, 12),
      (r.model || '?').split('/').pop().slice(0, 17),
      ...['input', 'cacheWrite', 'cacheRead', 'output'].map((p) => kilo(r.usage[p])),
      failed ? '-' : usd(r.total, 4), failed ? clean(r.error || '?', 10) : SOURCES[r.source],
      `${many ? `${r.project}/${r.task}  ` : ''}${(r.title ?? '').slice(0, 16).trimEnd()}`,
    ];
  });
  const head = ['Zeit (UTC)', 'Art', 'Modell', 'Eingabe', 'neu', 'gelesen', 'Ausgabe', 'Kosten', 'Quelle', 'Session'];
  return `${align([head, ...rows], [0, 1, 2, 8, 9]).join('\n')}\n`;
}

function render(r) {
  if (!r.requests) return 'Noch keine Kosten erfasst.\n';
  const share = (value) => percent(value / (r.total || 1));
  const rows = (list) => list.map((g) => [g.name, g.requests, usd(g.usd), usd(g.usd / g.requests, 4), percent(g.cacheHit), kilo(g.outputTokens)]);
  const head = (name) => [name, 'Anfragen', 'Kosten', 'je Anfr.', 'Cache', 'Ausgabe'];
  // Erst 100 % nennen, wenn es wirklich alles ist.
  const origin = r.measured >= 1 ? 'Alles vom Anbieter gemeldet.'
    : r.measured ? `${Math.floor(r.measured * 100)} % vom Anbieter gemeldet, Rest von Pi berechnet oder geschätzt.`
      : 'Von Pi berechnet oder geschätzt.';
  let out = `lpi report  ${r.from.slice(0, 10)} bis ${r.to.slice(0, 10)}\n`
    + `Gesamt ${usd(r.total)} in ${r.requests} Anfragen. ${origin}\n`;
  out += table('Wofür', ['Posten', 'Kosten', 'Anteil'], r.costTypes.map((c) => [c.name, usd(c.usd), share(c.usd)]));
  out += table('Modelle', head('Modell'), rows(r.models));
  if (r.tasks.length > 1) out += table('Projekte und Tasks', head('Projekt/Task'), rows(r.tasks));
  out += table('Thinking-Stufe', head('Stufe'), rows(r.thinkingLevels));
  out += table('Tage (UTC)', head('Tag'), rows(r.days.slice(-14)));
  out += table('Teuerste Sessions', ['Beginn und erste Nachricht', 'Anfragen', 'Kosten', 'max. Kontext'],
    r.sessions.slice(0, 8).map((s) => [`${s.start.slice(5, 16).replace('T', ' ')}  ${s.title.slice(0, 45)}`, s.requests, usd(s.usd), kilo(s.maxContext)]));
  out += table('Verlorener Cache (neu geschrieben)', ['Ursache', 'Mal', 'Tokens', 'Kosten'],
    r.cacheLosses.filter((c) => c.name !== CAUSES.start).map((c) => [c.name, c.count, kilo(c.tokens), usd(c.usd)]));
  const w = r.warming;
  out += '\nCache warm halten\n'
    + (w.requests
      ? `  ${w.requests} Anfragen für ${usd(w.cost)}, ${w.helped} Mal den Cache gerettet: gespart ${usd(w.saved)}, netto ${usd(w.net)}\n`
      : '  bisher keine Anfragen\n')
    + (w.returnShare === null ? '' : `  Nach ${w.pauses} Pausen über 5 Min. (auch Sessionenden) kamst du in ${percent(w.returnShare)} `
      + 'binnen 30 Min. zurück. Warmhalten lohnt sich ab etwa 25 %.\n');
  out += table('Was den Kontext teuer macht (Schreiben und jedes spätere Mitlesen)', ['Inhalt', 'Tokens', 'gelesen', 'Kosten'],
    r.largestContent.slice(0, 8).map((i) => [`${i.tool}: ${i.what.slice(0, 50)}`, kilo(i.tokens), `${i.reads}×`, usd(i.usd)]));
  out += table('Nach Werkzeug', ['Quelle', 'Anzahl', 'Tokens', 'Kosten'],
    r.tools.slice(0, 8).map((t) => [t.name, t.count, kilo(t.tokens), usd(t.usd)]));
  if (r.errors.length) out += `\nFehlgeschlagene Anfragen: ${r.errors.map((e) => `${e.count}× ${e.name}`).join(', ')}\n`;
  if (r.findings.length) out += `\nAuffälligkeiten\n${r.findings.map((f) => `  - ${f}`).join('\n')}\n`;
  return out;
}

// --- Aufruf ------------------------------------------------------------------------
const tag = (list, project, task) => list.map((item) => Object.assign(item, { project, task }));
const factsIn = (home) => files(join(home, '.pi/agent/sessions'))
  .filter((f) => f.endsWith('.jsonl')).flatMap((f) => sessionFacts(readLines(f)));

// Gesicherte Ursachen wurden aus Agentendaten erzeugt, also erneut säubern.
const restore = (list) => list.filter((f) => f.usage && f.cost).map((f) => ({
  ...f, session: clean(f.session, 40), title: clean(f.title, 50), model: clean(f.model), level: clean(f.level, 10),
  items: (f.items ?? []).map((i) => ({ ...i, tool: clean(i.tool, 30), what: clean(i.what, 60) })),
}));

// Kostenbuch-Ordner eines Projekts: TASK.jsonl, TASK.context.jsonl und "project".
function readLedger(dir, ledger, facts, fallback) {
  let project = fallback;
  try {
    project = clean(readFileSync(join(dir, 'project'), 'utf8').trim().split('/').pop(), 30) || fallback;
  } catch { /* ohne Namen */ }
  for (const path of files(dir).filter((f) => f.endsWith('.jsonl'))) {
    const [, task, context] = /^(.*?)(\.context)?\.jsonl$/.exec(relative(dir, path));
    if (context) facts.push(...tag(restore(readLines(path)), project, task));
    else ledger.push(...tag(readLines(path), project, task));
  }
  return project;
}

async function load(data) {
  const ledger = [];
  const facts = [];
  if (data) {
    const names = new Map();
    const ids = (sub) => {
      try { return readdirSync(join(data, sub)); } catch { return []; }
    };
    for (const id of ids('ledger')) names.set(id, readLedger(join(data, 'ledger', id), ledger, facts, id));
    for (const sub of ['live', 'sessions']) {
      for (const id of ids(sub)) {
        const project = names.get(id) ?? id;
        for (const name of ids(join(sub, id))) {
          const path = join(data, sub, id, name);
          if (sub === 'sessions') facts.push(...tag(factsIn(path), project, name));
          else ledger.push(...tag(readLines(path), project, name.replace(/\.jsonl$/, '')));
        }
      }
    }
  } else {
    // Im Agenten: nur dieses Projekt. Das Kostenbuch ist dort nur lesbar.
    const task = process.env.LPI_TASK || 'main';
    const project = readLedger(process.env.LPI_LEDGER || '/run/lpi/ledger', ledger, facts, 'projekt');
    try {
      const res = await fetch(process.env.LPI_USAGE_URL || 'http://127.0.0.1:4180/lpi/usage', { signal: AbortSignal.timeout(3000) });
      if (res.ok) ledger.push(...tag(parseLines(await res.text()), project, task));
    } catch { /* kein Gate */ }
    facts.push(...tag(factsIn(process.env.HOME || homedir()), project, task));
  }
  return merge(ledger, facts);
}

async function main(args) {
  const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  if (value('--context')) {
    for (const fact of factsIn(value('--context'))) console.log(JSON.stringify(fact));
    return;
  }
  const days = Number(value('--days') ?? 0);
  const task = value('--task');
  const records = (await load(value('--data'))).filter((r) => !task || r.task === task);
  const since = days > 0 ? Date.now() - days * 86_400_000 : 0;
  if (args.includes('--requests')) {
    const list = records.filter((r) => r.ts >= since);
    process.stdout.write(args.includes('--json')
      ? list.map((r) => `${JSON.stringify(r)}\n`).join('') : renderRequests(list));
    return;
  }
  const report = analyze(records, Date.now(), since);
  process.stdout.write(args.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : render(report));
}

await main(process.argv.slice(2));
