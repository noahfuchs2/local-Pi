// Liest aus den Antworten der Modell-APIs, was eine Anfrage verbraucht und
// gekostet hat. Drei Formate: Anthropic Messages, Chat Completions, Responses.

const LIMIT = 16 * 1024 * 1024; // mehr wird nicht zum Auswerten zwischengespeichert
const num = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);
const money = (value) => (Number.isFinite(value) && value >= 0 ? value : null);

export function normalize(usage) {
  if (!usage) return { cost: null };
  const details = usage.prompt_tokens_details ?? usage.input_tokens_details;
  const openai = usage.prompt_tokens !== undefined || details !== undefined;
  const cacheRead = num(openai ? details?.cached_tokens : usage.cache_read_input_tokens);
  const cacheWrite = num(openai ? details?.cache_write_tokens : usage.cache_creation_input_tokens);
  const prompt = num(usage.prompt_tokens ?? usage.input_tokens);
  const outputDetails = usage.completion_tokens_details ?? usage.output_tokens_details;
  let cost = money(usage.cost);
  // Mit eigenem Anbieter-Key (BYOK) ist "cost" nur die Gebühr.
  if (cost !== null && usage.is_byok) cost += num(usage.cost_details?.upstream_inference_cost);
  return {
    // OpenAI zählt Cache-Tokens in der Eingabe mit, Anthropic nicht.
    input: openai ? Math.max(0, prompt - cacheRead - cacheWrite) : prompt,
    cacheRead,
    cacheWrite,
    cacheWrite1h: num(usage.cache_creation?.ephemeral_1h_input_tokens),
    output: num(usage.completion_tokens ?? usage.output_tokens),
    reasoning: num(outputDetails?.reasoning_tokens ?? outputDetails?.thinking_tokens),
    cost,
    promptCost: money(usage.cost_details?.upstream_inference_prompt_cost),
    outputCost: money(usage.cost_details?.upstream_inference_completions_cost),
  };
}

// Nimmt die Antwort stückweise entgegen, ohne sie zu verändern.
export function createMeter(stream) {
  const decoder = new TextDecoder();
  let buffer = '';
  const found = { id: null, model: null, host: null, usage: null };

  function take(text) {
    // Bei langen Antworten sind die meisten Zeilen Textstücke ohne Zahlen.
    if (stream && found.id && !text.includes('"usage"')) return;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    const head = data?.message ?? data?.response ?? data;
    if (!head || typeof head !== 'object') return;
    if (typeof head.id === 'string') found.id = head.id;
    if (typeof head.model === 'string') found.model = head.model;
    if (typeof head.provider === 'string') found.host = head.provider;
    // Anthropic liefert die Zahlen in zwei Teilen, die sich ergänzen.
    for (const usage of [head.usage, data.usage]) {
      if (!usage) continue;
      found.usage ??= {};
      for (const [name, value] of Object.entries(usage)) {
        if (value !== null && value !== undefined) found.usage[name] = value;
      }
    }
  }

  return {
    push(chunk) {
      if (!stream && buffer.length > LIMIT) return;
      buffer += decoder.decode(chunk, { stream: true });
      if (!stream) return;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line.startsWith('data:')) take(line.slice(5));
      }
    },
    result() {
      if (!stream && buffer) take(buffer);
      return { id: found.id, model: found.model, host: found.host, ...normalize(found.usage) };
    },
  };
}
