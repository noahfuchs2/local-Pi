// Macht aus Pis JSON-Events eine lesbare Live-Ausgabe für `lpi run`.
// Exit-Code 1, wenn die letzte Modellantwort ein Fehler war oder keine kam.
import readline from 'node:readline';

const total = { input: 0, output: 0, cacheRead: 0, cost: 0 };
let last = null;
let midLine = false;

const clean = (s) => String(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
function line(text) {
  process.stdout.write(`${midLine ? '\n' : ''}${text}\n`);
  midLine = false;
}
function describe(args) {
  const text = args?.command ?? args?.path ?? args?.pattern ?? JSON.stringify(args ?? {});
  const first = clean(String(text).split('\n')[0]);
  return first.length > 160 ? `${first.slice(0, 160)} …` : first;
}

for await (const raw of readline.createInterface({ input: process.stdin })) {
  if (!raw.trim()) continue;
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    line(clean(raw));
    continue;
  }
  if (event.type === 'message_update') {
    const update = event.assistantMessageEvent;
    if (update?.type === 'text_delta' && update.delta) {
      const text = String(update.delta).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
      process.stdout.write(text);
      midLine = !text.endsWith('\n');
    }
  } else if (event.type === 'tool_execution_start') {
    line(`→ ${event.toolName}: ${describe(event.args)}`);
  } else if (event.type === 'tool_execution_end' && event.isError) {
    const text = (event.result?.content ?? []).map((c) => c.text ?? '').join('\n').trim();
    line(`✗ ${event.toolName}: ${clean(text.split('\n').slice(-3).join(' | ')).slice(0, 300)}`);
  } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
    last = event.message;
    const usage = last.usage ?? {};
    total.input += usage.input ?? 0;
    total.output += usage.output ?? 0;
    total.cacheRead += usage.cacheRead ?? 0;
    total.cost += usage.cost?.total ?? 0;
    if (last.stopReason === 'error') line(`✗ Modellfehler: ${clean(last.errorMessage ?? 'unbekannt')}`);
  }
}
line('');
line(`Tokens: ${total.input} ein, ${total.output} aus, ${total.cacheRead} Cache · ca. $${total.cost.toFixed(4)}`);
process.exitCode = !last || ['error', 'aborted'].includes(last.stopReason) ? 1 : 0;
