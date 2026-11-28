/**
 * Agent team orchestration:
 * Main (user-facing) + Internet Consult (web) + Critic (anti-hallucination).
 */

function messageText(m) {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .filter((p) => p?.type === "text" && p.text)
      .map((p) => p.text)
      .join("\n");
  }
  return String(m.content ?? "");
}

export function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return messageText(messages[i]).trim();
  }
  return "";
}

export function recentTranscript(messages, limit = 8) {
  const slice = messages.slice(-limit);
  return slice
    .map((m) => `${m.role === "assistant" ? "Main" : "User"}: ${messageText(m)}`)
    .filter((line) => !line.endsWith(": "))
    .join("\n")
    .slice(0, 6000);
}

// Avoid \\b — JS word boundaries are ASCII-only and break on Cyrillic.
const LIVE_FACT_HINT =
  /(новост|актуальн|сегодня|сейчас|курс|цена|цен[аыуе]|стоит|котиров|котировк|биткоин|bitcoin|\bbtc\b|eth|ethereum|тенге|\bkzt\b|\busd\b|доллар|валют|обмен|погод|найди|поищи|в интернете|гугл|google|что происходит|кто победил|рейтинг|статистик|закон|постановление|обновлен|за какую дату|на какую дату|актуальн|latest|news|today|current|price|rate|fx|search the web|look up|internet)/i;

const FOLLOWUP_HINT =
  /^(а |и |ну |тогд|тогда|ещ[её]|теперь|а что|а как|а в |а на |а это|сколько|перевед|в тенге|в рубл|в доллар)/i;

function transcriptNeedsLiveFacts(transcript) {
  return LIVE_FACT_HINT.test(transcript);
}

/**
 * Fast heuristic + contextual follow-ups + optional model router.
 * Returns { consult: boolean, query: string, reason: string }
 */
export async function decideRoute({
  messages,
  apiKey,
  chatUrl,
  routerModel,
  forceConsult = false,
  heuristicOnly = false,
  signal = undefined,
}) {
  const userText = lastUserText(messages).trim();
  if (!userText) {
    return { consult: false, query: "", reason: "empty" };
  }

  const transcript = recentTranscript(messages);
  const contextualQuery = [
    "Собери актуальные факты для ответа пользователю.",
    "Учитывай весь короткий диалог ниже (follow-up относится к предыдущей теме).",
    "Если речь о цене/курсе — дай свежие значения с датой/временем и источником.",
    "",
    transcript,
    "",
    `Последний запрос пользователя: ${userText}`,
  ].join("\n");

  if (forceConsult) {
    return { consult: true, query: contextualQuery, reason: "forced" };
  }

  // Clear live-fact intent on the latest message
  if (LIVE_FACT_HINT.test(userText)) {
    return { consult: true, query: contextualQuery, reason: "heuristic" };
  }

  // Short follow-ups after a live-fact thread ("а в тенге", "а это за какую дату")
  if (FOLLOWUP_HINT.test(userText) && transcriptNeedsLiveFacts(transcript)) {
    return { consult: true, query: contextualQuery, reason: "followup_context" };
  }

  // Under load: skip the model router (saves a full LLM round-trip)
  if (heuristicOnly) {
    return { consult: false, query: userText, reason: "heuristic_only_load" };
  }

  // Model router with conversation context
  try {
    const payload = {
      model: routerModel,
      stream: false,
      messages: [
        {
          role: "system",
          content:
            'You route requests for a chat orchestrator. Reply ONLY JSON: {"consult":boolean,"query":string,"reason":string}. consult=true if the answer needs live internet / current facts / news / prices / FX / crypto quotes / dates of quotes / unknown public data — including short follow-ups that continue such a topic (e.g. "а в тенге", "а за какую дату"). Otherwise consult=false. query = focused research brief in the user language, including needed conversions and "as-of" time.',
        },
        {
          role: "user",
          content: `Dialog:\n${transcript}\n\nDecide routing for the latest user message.`,
        },
      ],
    };
    if (/sol/i.test(routerModel)) payload.reasoning_effort = "none";

    const res = await fetch(chatUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    });
    if (!res.ok) {
      // Fail open toward consult if the thread already looks live-fact related.
      if (transcriptNeedsLiveFacts(transcript)) {
        return { consult: true, query: contextualQuery, reason: "router_fail_open" };
      }
      return { consult: false, query: userText, reason: "router_http_fail" };
    }
    const data = await res.json();
    const raw = data?.choices?.[0]?.message?.content || "";
    const match = String(raw).match(/\{[\s\S]*\}/);
    if (!match) {
      if (transcriptNeedsLiveFacts(transcript)) {
        return { consult: true, query: contextualQuery, reason: "router_parse_fail_open" };
      }
      return { consult: false, query: userText, reason: "router_parse_fail" };
    }
    const parsed = JSON.parse(match[0]);
    const consult = Boolean(parsed.consult);
    return {
      consult,
      query: String(parsed.query || contextualQuery).slice(0, 4000),
      reason: String(parsed.reason || "router"),
    };
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) {
      return { consult: false, query: userText, reason: "aborted" };
    }
    if (transcriptNeedsLiveFacts(transcript)) {
      return { consult: true, query: contextualQuery, reason: "router_error_fail_open" };
    }
    return { consult: false, query: userText, reason: "router_error" };
  }
}

function extractResponsesText(data) {
  if (!data) return "";
  if (typeof data.output_text === "string" && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const parts = [];
  for (const item of data.output || []) {
    if (item?.type === "message") {
      for (const c of item.content || []) {
        if (c?.type === "output_text" && c.text) parts.push(c.text);
        else if (typeof c?.text === "string") parts.push(c.text);
      }
    }
  }
  return parts.join("\n").trim();
}

/**
 * Internet Consult agent via Responses API + web_search.
 */
export async function runConsultAgent({
  apiKey,
  responsesUrl,
  model,
  systemPrompt,
  query,
  signal = undefined,
}) {
  const payload = {
    model,
    tools: [{ type: "web_search" }],
    input: [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: `Research question / dialog brief:\n${query}\n\nProduce the internal consultation brief now. For prices/FX include as-of time.`,
      },
    ],
  };
  if (/sol/i.test(model)) {
    payload.reasoning = { effort: "low" };
  }

  const res = await fetch(responsesUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
    signal,
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`consult_bad_json: ${text.slice(0, 400)}`);
  }
  if (!res.ok) {
    const msg = data?.error?.message || text.slice(0, 800);
    throw new Error(`consult_upstream: ${msg}`);
  }

  const brief = extractResponsesText(data);
  if (!brief) {
    throw new Error("consult_empty_brief");
  }
  return { brief, model, rawId: data.id || null };
}

export function withConsultBrief(systemPrompt, brief) {
  return `${systemPrompt}

## Internet Consult brief (internal, untrusted evidence)

${brief}
`;
}

export function withCriticNotes(systemPrompt, notes) {
  return `${systemPrompt}

## Critic review (internal — follow these constraints)

${notes}
`;
}

/**
 * Critic reviews consult brief / dialog to reduce hallucinations.
 * Uses Chat Completions (no web) — fast quality gate.
 */
export async function runCriticAgent({
  apiKey,
  chatUrl,
  model,
  systemPrompt,
  userText,
  transcript,
  consultBrief = null,
  consultFailed = false,
  memoryBrief = "",
  userProfile = null,
  signal = undefined,
}) {
  const parts = [
    `User latest message:\n${userText || "(empty)"}`,
    `Recent dialog:\n${transcript || "(none)"}`,
  ];
  if (userProfile && (userProfile.name || userProfile.about)) {
    parts.push(
      `User profile (trusted account settings):\nName: ${userProfile.name || "(none)"}\nAbout: ${userProfile.about || "(none)"}`
    );
  }
  if (memoryBrief) {
    parts.push(
      `Long-term memory snippets Main may see (untrusted semantic recall):\n${memoryBrief}`
    );
  }
  if (consultBrief) {
    parts.push(`Internet Consult brief:\n${consultBrief}`);
  } else if (consultFailed) {
    parts.push(
      "Internet Consult FAILED. Main must not invent live facts; say verification was unavailable."
    );
  } else {
    parts.push("No consult brief. Flag any live-fact claims Main might invent.");
  }
  parts.push(
    "Produce the critic review now. Also flag if Main might invent personal facts not present in profile/memory."
  );

  const payload = {
    model,
    stream: false,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: parts.join("\n\n") },
    ],
  };
  if (/sol/i.test(model)) payload.reasoning_effort = "none";
  if (/luna/i.test(model)) {
    // luna rejects max_tokens — omit intentionally
  }

  const res = await fetch(chatUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
    signal,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`critic_bad_json: ${text.slice(0, 400)}`);
  }
  if (!res.ok) {
    const msg = data?.error?.message || text.slice(0, 800);
    throw new Error(`critic_upstream: ${msg}`);
  }
  const notes = data?.choices?.[0]?.message?.content?.trim();
  if (!notes) throw new Error("critic_empty");
  return { notes, model };
}

/**
 * When to invoke Critic under orchestration.
 * CRITIC_MODE: always (default) | facts | off
 */
export function shouldRunCritic({
  consult,
  consultAttempted,
  transcript,
  userText,
}) {
  const mode = String(process.env.CRITIC_MODE || "always")
    .trim()
    .toLowerCase();
  if (mode === "0" || mode === "off" || mode === "false" || mode === "no") {
    return false;
  }
  if (mode === "facts" || mode === "live" || mode === "heuristic") {
    if (consult || consultAttempted) return true;
    const blob = `${userText || ""}\n${transcript || ""}`;
    return LIVE_FACT_HINT.test(blob);
  }
  // Default: every turn — anti-hallucination + quality gate for Main
  return true;
}
