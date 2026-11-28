import "dotenv/config";
import http from "node:http";
import { readFile } from "node:fs/promises";
import { join, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Buffer } from "node:buffer";
import {
  decideRoute,
  lastUserText,
  recentTranscript,
  runConsultAgent,
  runCriticAgent,
  shouldRunCritic,
  withConsultBrief,
  withCriticNotes,
} from "./lib/orchestrator.mjs";
import {
  clearSessionCookie,
  clampPasswordInput,
  readSessionToken,
  setSessionCookie,
  validateRegisterInput,
} from "./lib/auth.mjs";
import {
  authenticateUser,
  closeDb,
  countUsers,
  createSession,
  createUser,
  dbEnabled,
  dbHealth,
  deleteChat,
  deleteExpiredSessions,
  deleteSession,
  getChat,
  getUserBySessionToken,
  importChats,
  initDb,
  listChats,
  listChatsFull,
  sanitizeDbError,
  updateUserProfile,
  upsertChat,
  validateChatId,
} from "./lib/db.mjs";
import {
  backfillMemoryBackground,
  embeddingModel,
  formatMemoryBrief,
  indexChatMessagesBackground,
  indexUserProfileBackground,
  memoryEnabled,
  memoryStats,
  searchMemory,
  withMemoryBrief,
  withUserProfile,
} from "./lib/memory.mjs";
import { clientIp, rateLimit, sweepRateLimits } from "./lib/rate-limit.mjs";
import { createAdmission } from "./lib/admission.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const port = Number(process.env.PORT || 3000);
const host = stripQuotes(process.env.HOST || "0.0.0.0") || "0.0.0.0";
const apiKey = stripQuotes(process.env.AI_API_KEY || "");
const apiUrl = stripQuotes(
  process.env.AI_API_URL || "https://api.openai.com/v1/chat/completions"
);
const responsesUrl = stripQuotes(
  process.env.AI_RESPONSES_URL || "https://api.openai.com/v1/responses"
);
const transcribeUrl = stripQuotes(
  process.env.AI_TRANSCRIBE_URL || "https://api.openai.com/v1/audio/transcriptions"
);
const transcribeModel = stripQuotes(
  process.env.OPENAI_TRANSCRIBE_MODEL || "gpt-4o-mini-transcribe"
);
const orchestrationEnabled =
  process.env.ORCHESTRATION !== "0" && process.env.ORCHESTRATION !== "false";
const trustProxy =
  process.env.TRUST_PROXY === "1" || process.env.TRUST_PROXY === "true";

/** Models that reject max_tokens / max_completion_tokens. */
const NO_MAX_TOKEN_MODELS = /luna/i;
/** Sol on Chat Completions needs reasoning_effort=none for plain chat replies. */
const SOL_CHAT_MODELS = /sol/i;

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_CHAT_BODY_BYTES = Math.min(
  MAX_BODY_BYTES,
  Math.max(256 * 1024, Number(process.env.MAX_CHAT_BODY_BYTES || 8 * 1024 * 1024) || 8 * 1024 * 1024)
);
const MAX_AUTH_BODY_BYTES = 16 * 1024;
const UI_ROOT = resolve(join(root, "ui"));
const RATE_AUTH = { limit: 30, windowMs: 15 * 60 * 1000 };
const RATE_CHAT = { limit: 120, windowMs: 60 * 1000 };
const RATE_TRANSCRIBE = { limit: 60, windowMs: 60 * 1000 };
const RATE_API = { limit: 300, windowMs: 60 * 1000 };
/**
 * Bootstrap is unauthenticated but heavier than health.
 * Sized for ~10 req/s from one NAT/IP; health stays unlimited (LB probes).
 */
const RATE_BOOTSTRAP = { limit: 900, windowMs: 60 * 1000 };
const CHAT_CONCURRENCY = Math.min(
  100,
  Math.max(1, Number(process.env.CHAT_CONCURRENCY || 30) || 30)
);
const CHAT_QUEUE = Math.min(
  200,
  Math.max(0, Number(process.env.CHAT_QUEUE || 60) || 60)
);
const CHAT_QUEUE_WAIT_MS = Math.min(
  60_000,
  Math.max(0, Number(process.env.CHAT_QUEUE_WAIT_MS || 15_000) || 15_000)
);
const CHAT_HISTORY_LIMIT = Math.min(
  80,
  Math.max(6, Number(process.env.CHAT_HISTORY_LIMIT || 24) || 24)
);
const chatAdmission = createAdmission({
  concurrency: CHAT_CONCURRENCY,
  maxQueue: CHAT_QUEUE,
  maxWaitMs: CHAT_QUEUE_WAIT_MS,
});

function trimHistory(messages, limit = CHAT_HISTORY_LIMIT) {
  if (!Array.isArray(messages) || messages.length <= limit) return messages;
  return messages.slice(-limit);
}

const models = loadModels();
const defaultModel = models[0] || "gpt-6-luna";
const consultModel = stripQuotes(
  process.env.OPENAI_CONSULT_MODEL ||
    process.env.OPENAI_MODEL_2 ||
    "gpt-6-sol"
);
const criticModel = stripQuotes(
  process.env.OPENAI_CRITIC_MODEL || defaultModel
);
const routerModel = stripQuotes(
  process.env.OPENAI_ROUTER_MODEL || defaultModel
);

const mainPrompt = await readFile(join(root, "agents/main.md"), "utf8");
const consultPrompt = await readFile(join(root, "agents/consult.md"), "utf8");
const criticPrompt = await readFile(join(root, "agents/critic.md"), "utf8");

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function stripQuotes(value) {
  return String(value || "").replace(/^["']|["']$/g, "").trim();
}

function registerMode() {
  const raw = stripQuotes(process.env.ALLOW_REGISTER || "first").toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") {
    return "open";
  }
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") {
    return "closed";
  }
  return "first";
}

async function registrationAllowed() {
  const mode = registerMode();
  if (mode === "open") return { allowed: true, mode };
  if (mode === "closed") return { allowed: false, mode };
  if (!dbEnabled()) return { allowed: false, mode };
  try {
    const n = await countUsers();
    return { allowed: n === 0, mode };
  } catch {
    return { allowed: false, mode };
  }
}

function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), geolocation=(), payment=()"
  );
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  // Baseline CSP: UI is same-origin; allow Google Fonts used by index.html
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob:",
      "font-src 'self' https://fonts.gstatic.com data:",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "script-src 'self' 'unsafe-inline'",
      "connect-src 'self'",
    ].join("; ")
  );
  if (
    process.env.COOKIE_SECURE === "1" ||
    process.env.COOKIE_SECURE === "true"
  ) {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }
}

/**
 * Block cross-site state-changing requests (basic CSRF for cookie auth).
 * Allows no-Origin clients (same-site navigations, curl, SSE follow-ups).
 */
function enforceSameOrigin(req, res) {
  const origin = String(req.headers.origin || "").trim();
  if (!origin) return true;
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    json(res, 403, { error: "csrf_rejected", message: "Неверный Origin" });
    return false;
  }
  const host = trustProxy
    ? String(req.headers["x-forwarded-host"] || req.headers.host || "")
        .split(",")[0]
        .trim()
    : String(req.headers.host || "").trim();
  if (!host || originHost.toLowerCase() !== host.toLowerCase()) {
    json(res, 403, { error: "csrf_rejected", message: "Запрос с чужого Origin" });
    return false;
  }
  return true;
}

function enforceRateLimit(req, res, scope, opts, identity = "") {
  const ip = clientIp(req, { trustProxy });
  const key = identity ? `${scope}:u:${identity}` : `${scope}:ip:${ip}`;
  const result = rateLimit(key, opts);
  res.setHeader("X-RateLimit-Remaining", String(result.remaining));
  if (!result.ok) {
    res.setHeader("Retry-After", String(result.retryAfterSec));
    json(res, 429, {
      error: "rate_limited",
      message: "Слишком много запросов. Подождите немного.",
      retryAfterSec: result.retryAfterSec,
    });
    return false;
  }
  return true;
}

function loadModels() {
  const list = [];
  for (let i = 1; i <= 50; i++) {
    const raw = process.env[`OPENAI_MODEL_${i}`];
    if (raw === undefined || raw === "") break;
    const id = stripQuotes(raw);
    if (id && !list.includes(id)) list.push(id);
  }
  if (!list.length) {
    const legacy = stripQuotes(process.env.AI_MODEL || "");
    if (legacy) list.push(legacy);
  }
  if (!list.length) list.push("gpt-6-luna");
  return list;
}

function shouldOmitMaxTokens(modelId) {
  return (
    process.env.AI_OMIT_MAX_TOKENS === "1" ||
    process.env.AI_OMIT_MAX_TOKENS === "true" ||
    NO_MAX_TOKEN_MODELS.test(modelId)
  );
}

function json(res, status, body) {
  applySecurityHeaders(res);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function publicErrorMessage(err, fallback = "Внутренняя ошибка") {
  const raw = String(err?.message || err || "");
  if (!raw) return fallback;
  if (/^(invalid_|email_taken|name_required|unauthorized|forbidden)/i.test(raw)) {
    return raw.slice(0, 200);
  }
  if (process.env.NODE_ENV === "production") return fallback;
  return sanitizeDbError(raw);
}

function stripTokenLimits(obj) {
  if (!obj || typeof obj !== "object") return obj;
  const {
    max_tokens: _a,
    max_completion_tokens: _b,
    max_output_tokens: _c,
    ...rest
  } = obj;
  return rest;
}

function extractDeltaText(parsed) {
  const choice = parsed?.choices?.[0];
  const delta = choice?.delta;
  if (!delta) return "";
  if (typeof delta.content === "string") return delta.content;
  if (Array.isArray(delta.content)) {
    return delta.content
      .map((part) => (typeof part === "string" ? part : part?.text || ""))
      .join("");
  }
  if (typeof delta.text === "string") return delta.text;
  return "";
}

function resolveModel(requested) {
  const id = stripQuotes(requested || "");
  if (id && models.includes(id)) return id;
  return defaultModel;
}

async function readBody(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error("payload_too_large");
      err.code = "payload_too_large";
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, limit = MAX_BODY_BYTES) {
  const raw = await readBody(req, limit);
  return JSON.parse(raw.toString("utf8") || "{}");
}

async function currentUser(req) {
  if (!dbEnabled()) return null;
  const token = readSessionToken(req);
  if (!token) return null;
  return getUserBySessionToken(token);
}

async function requireUser(req, res) {
  if (!dbEnabled()) {
    json(res, 503, {
      error: "database_unavailable",
      message: "База данных недоступна",
    });
    return null;
  }
  const user = await currentUser(req);
  if (!user) {
    json(res, 401, { error: "unauthorized", message: "Войдите в аккаунт" });
    return null;
  }
  return user;
}

function isAllowedImageUrl(url) {
  const s = String(url || "").trim();
  if (!s || s.length > 6_000_000) return false;
  if (/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(s)) return true;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** Normalize client messages into Chat Completions content parts. */
function normalizeMessages(messages) {
  return messages.map((m) => {
    const role = m?.role === "assistant" ? "assistant" : "user";
    const content = m?.content;
    if (typeof content === "string") {
      return { role, content: content.slice(0, 200_000) };
    }
    if (Array.isArray(content)) {
      const parts = [];
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof part.text === "string") {
          parts.push({ type: "text", text: part.text.slice(0, 200_000) });
        } else if (part.type === "image_url" && part.image_url?.url) {
          const url = String(part.image_url.url);
          if (!isAllowedImageUrl(url)) continue;
          parts.push({
            type: "image_url",
            image_url: {
              url,
              detail: part.image_url.detail === "low" ? "low" : "auto",
            },
          });
        } else if (part.type === "file" && part.file) {
          const file = {};
          if (part.file.file_data) {
            const data = String(part.file.file_data);
            // Only allow data: file payloads (no remote SSRF via file_id tricks alone is OK;
            // file_id is provider-scoped). Cap size.
            if (data.length <= 6_000_000 && /^data:/i.test(data)) {
              file.file_data = data;
            }
          }
          if (part.file.file_id) {
            const fid = String(part.file.file_id);
            if (/^[A-Za-z0-9_-]{1,128}$/.test(fid)) file.file_id = fid;
          }
          if (part.file.filename) {
            file.filename = String(part.file.filename).slice(0, 120);
          }
          if (file.file_data || file.file_id) {
            parts.push({ type: "file", file });
          }
        }
      }
      if (!parts.length) return { role, content: "" };
      return { role, content: parts };
    }
    return { role, content: String(content ?? "").slice(0, 200_000) };
  });
}

async function serveStatic(req, res) {
  let reqPath = req.url?.split("?")[0] || "/";
  if (reqPath === "/") reqPath = "/index.html";
  // Decode once; reject null bytes / weird encodings
  try {
    reqPath = decodeURIComponent(reqPath);
  } catch {
    applySecurityHeaders(res);
    res.writeHead(400).end("Bad path");
    return;
  }
  if (reqPath.includes("\0")) {
    applySecurityHeaders(res);
    res.writeHead(400).end("Bad path");
    return;
  }
  const relative = reqPath.replace(/^\/+/, "");
  const file = resolve(UI_ROOT, relative);
  const rootWithSep = UI_ROOT.endsWith(sep) ? UI_ROOT : UI_ROOT + sep;
  if (file !== UI_ROOT && !file.startsWith(rootWithSep)) {
    applySecurityHeaders(res);
    res.writeHead(403).end("Forbidden");
    return;
  }
  try {
    const data = await readFile(file);
    applySecurityHeaders(res);
    res.writeHead(200, {
      "content-type": mime[extname(file)] || "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(data);
  } catch {
    applySecurityHeaders(res);
    res.writeHead(404).end("Not found");
  }
}

/**
 * Stream a chat turn. Caller must hold an admission slot.
 * Prefer opts.body (parsed before acquire) so invalid requests never hold concurrency.
 */
async function chat(req, res, opts = {}) {
  if (!apiKey) {
    json(res, 500, {
      error: "missing_api_key",
      message: "Задайте AI_API_KEY в файле .env",
    });
    return;
  }

  let body = opts.body;
  if (!body || typeof body !== "object") {
    try {
      const raw = await readBody(req, MAX_CHAT_BODY_BYTES);
      body = JSON.parse(raw.toString("utf8") || "{}");
    } catch (err) {
      if (err.code === "payload_too_large") {
        json(res, 413, { error: "payload_too_large", message: "Слишком большой запрос" });
        return;
      }
      json(res, 400, { error: "invalid_json" });
      return;
    }
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) {
    json(res, 400, { error: "empty_messages" });
    return;
  }

  if (body.model && !models.includes(stripQuotes(body.model))) {
    json(res, 400, {
      error: "unknown_model",
      message: `Модель не из списка: ${models.join(", ")}`,
      models,
    });
    return;
  }

  const usedModel = resolveModel(body.model);
  const skipLimits = shouldOmitMaxTokens(usedModel);
  const normalizedFull = normalizeMessages(messages);
  if (normalizedFull.length > 80) {
    json(res, 400, {
      error: "too_many_messages",
      message: "Слишком длинная история в одном запросе",
    });
    return;
  }
  const normalized = trimHistory(normalizedFull);

  applySecurityHeaders(res);
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
  });

  const abort = new AbortController();
  const onClientClose = () => {
    try {
      abort.abort();
    } catch {
      /* ignore */
    }
  };
  req.on("close", onClientClose);

  const sendEvent = (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // Prefer shed decided at admission (excludes this holder from load).
  const shed =
    opts.shed === "soft" || opts.shed === "hard" || opts.shed === "none"
      ? opts.shed
      : chatAdmission.computeShed({ holding: true });
  if (shed !== "none") {
    sendEvent("status", {
      phase: "load_shed",
      message:
        shed === "hard"
          ? "Высокая нагрузка — ускоренный режим"
          : "Нагрузка — упрощённая оркестрация",
      level: shed,
    });
  }

  let systemContent = mainPrompt;
  let route = { consult: false, query: "", reason: "disabled" };
  let consultBrief = null;
  let consultAttempted = false;
  let consultFailed = false;
  let memoryHits = [];

  const user = await currentUser(req);
  const chatId = validateChatId(body.chatId || body.sessionId) || null;
  const userText = lastUserText(normalized);

  if (user) {
    systemContent = withUserProfile(systemContent, user);
  }

  const allowMemory = memoryEnabled() && shed !== "hard";
  if (user && allowMemory && userText) {
    sendEvent("status", {
      phase: "memory",
      message: "Ищу в долговременной памяти…",
    });
    try {
      memoryHits = await searchMemory({
        userId: user.id,
        query: userText,
        excludeChatId: chatId,
        signal: abort.signal,
      });
      if (memoryHits.length) {
        systemContent = withMemoryBrief(
          systemContent,
          formatMemoryBrief(memoryHits)
        );
        sendEvent("status", {
          phase: "memory_done",
          message: `Память: ${memoryHits.length} фрагмент(ов)`,
          hits: memoryHits.length,
        });
      } else {
        sendEvent("status", {
          phase: "memory_done",
          message: "Память: ничего релевантного",
          hits: 0,
        });
      }
    } catch (err) {
      if (abort.signal.aborted || err?.name === "AbortError") {
        res.end();
        req.off("close", onClientClose);
        return;
      }
      sendEvent("status", {
        phase: "memory_failed",
        message: "Память недоступна — продолжаю без неё",
        error: String(err?.message || err).slice(0, 300),
      });
    }
  }

  if (abort.signal.aborted) {
    res.end();
    req.off("close", onClientClose);
    return;
  }

  if (orchestrationEnabled) {
    sendEvent("status", { phase: "routing", message: "Оркестратор выбирает агента…" });
    if (abort.signal.aborted) {
      res.end();
      req.off("close", onClientClose);
      return;
    }
    route = await decideRoute({
      messages: normalized,
      apiKey,
      chatUrl: apiUrl,
      routerModel,
      forceConsult: Boolean(body.forceConsult),
      heuristicOnly: shed !== "none",
      signal: abort.signal,
    });

    // Under hard load skip expensive web consult unless heuristic already demanded it
    // and load is only soft — hard shed drops consult to keep Main answering.
    const allowConsult = route.consult && shed !== "hard";
    if (route.consult && !allowConsult) {
      route = { ...route, consult: false, reason: "shed_skip_consult" };
      sendEvent("status", {
        phase: "main_only",
        message: "Нагрузка: без веб-поиска, отвечает Main",
        reason: route.reason,
      });
    } else if (allowConsult) {
      consultAttempted = true;
      sendEvent("status", {
        phase: "consult",
        message: "Internet Consult ищет в сети…",
        agent: "consult",
        query: route.query,
      });
      try {
        const { brief, model: usedConsultModel } = await runConsultAgent({
          apiKey,
          responsesUrl,
          model: consultModel,
          systemPrompt: consultPrompt,
          query: route.query,
          signal: abort.signal,
        });
        consultBrief = brief;
        // Append onto existing systemContent — must NOT reset to bare mainPrompt
        // or User profile + Long-term memory are wiped on every consult success.
        systemContent = withConsultBrief(systemContent, brief);
        sendEvent("status", {
          phase: "consult_done",
          message: "Консультация готова",
          agent: "consult",
          model: usedConsultModel,
        });
      } catch (err) {
        if (abort.signal.aborted || err?.name === "AbortError") {
          res.end();
          req.off("close", onClientClose);
          return;
        }
        consultFailed = true;
        sendEvent("status", {
          phase: "consult_failed",
          message: "Консультант недоступен — без веба",
          error: String(err?.message || err).slice(0, 300),
        });
      }
    } else {
      sendEvent("status", {
        phase: "main_only",
        message: "Маршрут: только Main",
        reason: route.reason,
      });
    }

    if (abort.signal.aborted) {
      res.end();
      req.off("close", onClientClose);
      return;
    }

    const transcript = recentTranscript(normalized);
    const memoryBriefForCritic = memoryHits.length
      ? formatMemoryBrief(memoryHits)
      : "";
    const criticWanted =
      shed === "none" &&
      shouldRunCritic({
        consult: Boolean(consultBrief),
        consultAttempted,
        transcript,
        userText,
      });
    if (criticWanted) {
      sendEvent("status", {
        phase: "critic",
        message: "Critic проверяет факты и качество…",
        agent: "critic",
      });
      try {
        const { notes, model: usedCriticModel } = await runCriticAgent({
          apiKey,
          chatUrl: apiUrl,
          model: criticModel,
          systemPrompt: criticPrompt,
          userText,
          transcript,
          consultBrief,
          consultFailed,
          memoryBrief: memoryBriefForCritic,
          userProfile: user
            ? { name: user.name || "", about: user.about || "" }
            : null,
          signal: abort.signal,
        });
        systemContent = withCriticNotes(systemContent, notes);
        sendEvent("status", {
          phase: "critic_done",
          message: "Критик готов — отвечает Main…",
          agent: "critic",
          model: usedCriticModel,
        });
      } catch (err) {
        if (abort.signal.aborted || err?.name === "AbortError") {
          res.end();
          req.off("close", onClientClose);
          return;
        }
        sendEvent("status", {
          phase: "critic_failed",
          message: "Critic недоступен — Main ответит без ревью",
          error: String(err?.message || err).slice(0, 300),
        });
      }
    } else if (shed !== "none") {
      sendEvent("status", {
        phase: "critic_skipped",
        message: "Critic пропущен из‑за нагрузки",
      });
    }
  }

  sendEvent("status", { phase: "main", message: "Main печатает…", agent: "main" });

  let payload = {
    model: usedModel,
    stream: true,
    messages: [{ role: "system", content: systemContent }, ...normalized],
  };

  if (SOL_CHAT_MODELS.test(usedModel)) {
    payload.reasoning_effort = "none";
  }

  if (skipLimits) {
    payload = stripTokenLimits(payload);
  }

  let upstream;
  try {
    upstream = await fetch(apiUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: abort.signal,
    });
  } catch (err) {
    if (abort.signal.aborted) {
      res.end();
      req.off("close", onClientClose);
      return;
    }
    sendEvent("error", { message: "Не удалось связаться с моделью" });
    res.end();
    req.off("close", onClientClose);
    return;
  }

  if (!upstream.ok) {
    const text = await upstream.text();
    sendEvent("error", {
      message:
        process.env.NODE_ENV === "production"
          ? "Ошибка ответа модели"
          : text.slice(0, 1200),
      model: usedModel,
      omitMaxTokens: skipLimits,
    });
    res.end();
    req.off("close", onClientClose);
    return;
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  try {
    while (true) {
      if (abort.signal.aborted) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        break;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") {
          sendEvent("done", {
            routed: route,
            memoryHits: memoryHits.length,
          });
          res.end();
          req.off("close", onClientClose);
          return;
        }
        try {
          const parsed = JSON.parse(data);
          const delta = extractDeltaText(parsed);
          if (delta) {
            sendEvent("delta", { text: delta });
          }
        } catch {
          /* skip */
        }
      }
    }
    if (!abort.signal.aborted) {
      sendEvent("done", { routed: route, memoryHits: memoryHits.length });
    }
    res.end();
  } catch (err) {
    if (!abort.signal.aborted) {
      sendEvent("error", { message: "Сбой потока ответа" });
    }
    res.end();
  } finally {
    req.off("close", onClientClose);
  }
}

async function transcribe(req, res) {
  if (!apiKey) {
    json(res, 500, {
      error: "missing_api_key",
      message: "Задайте AI_API_KEY в файле .env",
    });
    return;
  }

  let body;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw.toString("utf8") || "{}");
  } catch (err) {
    if (err.code === "payload_too_large") {
      json(res, 413, { error: "payload_too_large" });
      return;
    }
    json(res, 400, { error: "invalid_json" });
    return;
  }

  const audioB64 = String(body.audio || "").replace(/^data:[^;]+;base64,/, "");
  if (!audioB64) {
    json(res, 400, { error: "missing_audio" });
    return;
  }

  let buffer;
  try {
    buffer = Buffer.from(audioB64, "base64");
  } catch {
    json(res, 400, { error: "invalid_audio" });
    return;
  }
  if (!buffer.length) {
    json(res, 400, { error: "empty_audio" });
    return;
  }

  const mimeType = stripQuotes(body.mimeType || "audio/webm") || "audio/webm";
  const filename = stripQuotes(body.filename || "voice.webm") || "voice.webm";
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: mimeType }), filename);
  form.append("model", transcribeModel);

  let upstream;
  try {
    upstream = await fetch(transcribeUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      body: form,
    });
  } catch (err) {
    json(res, 502, {
      error: "upstream_unreachable",
      message: String(err?.message || err),
    });
    return;
  }

  const text = await upstream.text();
  if (!upstream.ok) {
    json(res, upstream.status, {
      error: "upstream_error",
      message: text.slice(0, 1200),
    });
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    json(res, 502, { error: "bad_upstream_json", message: text.slice(0, 400) });
    return;
  }

  json(res, 200, {
    ok: true,
    text: parsed.text || "",
    model: transcribeModel,
  });
}

function buildAgentCatalog() {
  const criticMode = stripQuotes(process.env.CRITIC_MODE || "always") || "always";
  const criticActive =
    orchestrationEnabled &&
    !/^(0|off|false|no)$/i.test(criticMode);

  return [
    {
      id: "main",
      number: 1,
      name: "Main",
      role: "Агент 1 · главный",
      status: "active",
      skills: [
        "Общение с вами лицом к лицу",
        "Письмо, код, учёба, планы",
        "Сводка ответов команды агентов",
      ],
    },
    {
      id: "consult",
      number: 2,
      name: "Internet Consult",
      role: "Агент 2 · интернет",
      status: orchestrationEnabled ? "active" : "off",
      skills: [
        "Поиск актуальных фактов в сети",
        "Курсы, цены, новости с датой",
        "Работает под капотом у Main",
      ],
      model: consultModel,
    },
    {
      id: "critic",
      number: 3,
      name: "Critic",
      role: "Агент 3 · критик",
      status: criticActive ? "active" : "off",
      skills: [
        "Ловит галлюцинации у Main и Consult",
        "Проверяет каждый ответ перед отправкой",
        "Повышает точность и качество формулировок",
      ],
      model: criticModel,
      mode: criticMode,
    },
  ];
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  const url = reqUrl.pathname;
  const agentCatalog = buildAgentCatalog();

  if (req.method === "GET" && url === "/api/health") {
    // No rate limit — Docker/Caddy healthchecks + LB probes share one IP
    const db = await dbHealth();
    json(res, 200, {
      ok: true,
      db: {
        ok: Boolean(db.ok),
        configured: Boolean(db.configured),
      },
    });
    return;
  }

  if (req.method === "GET" && url === "/api/bootstrap") {
    if (!enforceRateLimit(req, res, "bootstrap", RATE_BOOTSTRAP)) return;
    const db = await dbHealth();
    const reg = await registrationAllowed();
    json(res, 200, {
      ok: true,
      model: defaultModel,
      models,
      orchestration: orchestrationEnabled,
      agentCatalog,
      registerAllowed: reg.allowed,
      registerMode: reg.mode,
      features: {
        attachments: true,
        voice: true,
        orchestration: orchestrationEnabled,
        postgres: db.configured === true,
        auth: db.configured === true,
        history: db.configured === true,
        memory: memoryEnabled(),
        register: reg.allowed,
      },
    });
    return;
  }

  if (req.method === "GET" && url === "/api/auth/me") {
    if (!dbEnabled()) {
      json(res, 503, { error: "database_unavailable" });
      return;
    }
    const user = await currentUser(req);
    json(res, 200, { user });
    return;
  }

  if (req.method === "POST" && url === "/api/auth/register") {
    if (!enforceSameOrigin(req, res)) return;
    if (!enforceRateLimit(req, res, "auth", RATE_AUTH)) return;
    if (!dbEnabled()) {
      json(res, 503, { error: "database_unavailable", message: "DATABASE_URL не задан" });
      return;
    }
    const reg = await registrationAllowed();
    if (!reg.allowed) {
      json(res, 403, {
        error: "registration_closed",
        message:
          reg.mode === "first"
            ? "Регистрация закрыта: аккаунт уже создан"
            : "Регистрация отключена",
        registerMode: reg.mode,
      });
      return;
    }
    try {
      const body = await readJson(req, MAX_AUTH_BODY_BYTES);
      const check = validateRegisterInput(body || {});
      if (!check.ok) {
        json(res, 400, { error: "invalid_input", message: check.message });
        return;
      }
      const user = await createUser({
        email: check.email,
        password: check.password,
        name: check.name,
      });
      const session = await createSession(user.id);
      setSessionCookie(res, session.token, session.expiresAt);
      json(res, 201, { user });
    } catch (err) {
      if (err?.code === "payload_too_large") {
        json(res, 413, { error: "payload_too_large" });
        return;
      }
      if (err instanceof SyntaxError) {
        json(res, 400, { error: "invalid_json" });
        return;
      }
      if (err?.code === "email_taken") {
        json(res, 409, {
          error: "email_taken",
          message: "Этот email уже зарегистрирован",
        });
        return;
      }
      json(res, 500, {
        error: "register_failed",
        message: publicErrorMessage(err, "Не удалось создать аккаунт"),
      });
    }
    return;
  }

  if (req.method === "POST" && url === "/api/auth/login") {
    if (!enforceSameOrigin(req, res)) return;
    if (!enforceRateLimit(req, res, "auth", RATE_AUTH)) return;
    if (!dbEnabled()) {
      json(res, 503, { error: "database_unavailable", message: "DATABASE_URL не задан" });
      return;
    }
    try {
      const body = await readJson(req, MAX_AUTH_BODY_BYTES);
      const email = String(body?.email || "");
      const password = clampPasswordInput(body?.password);
      if (password == null) {
        json(res, 400, {
          error: "invalid_input",
          message: "Пароль слишком длинный",
        });
        return;
      }
      const user = await authenticateUser(email, password);
      if (!user) {
        json(res, 401, {
          error: "invalid_credentials",
          message: "Неверный email или пароль",
        });
        return;
      }
      const session = await createSession(user.id);
      setSessionCookie(res, session.token, session.expiresAt);
      json(res, 200, { user });
    } catch (err) {
      if (err?.code === "payload_too_large") {
        json(res, 413, { error: "payload_too_large" });
        return;
      }
      if (err instanceof SyntaxError) {
        json(res, 400, { error: "invalid_json" });
        return;
      }
      json(res, 500, {
        error: "login_failed",
        message: publicErrorMessage(err, "Не удалось войти"),
      });
    }
    return;
  }

  if (req.method === "POST" && url === "/api/auth/logout") {
    if (!enforceSameOrigin(req, res)) return;
    const token = readSessionToken(req);
    if (dbEnabled() && token) {
      try {
        await deleteSession(token);
      } catch {
        /* ignore */
      }
    }
    clearSessionCookie(res);
    json(res, 200, { ok: true });
    return;
  }

  if (req.method === "PUT" && url === "/api/auth/profile") {
    if (!enforceSameOrigin(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    if (!enforceRateLimit(req, res, "api", RATE_API, user.id)) return;
    try {
      const body = await readJson(req, MAX_AUTH_BODY_BYTES);
      const updated = await updateUserProfile(user.id, {
        name: body?.name,
        about: body?.about,
      });
      indexUserProfileBackground(updated.id, updated.about);
      json(res, 200, { user: updated });
    } catch (err) {
      if (err instanceof SyntaxError) {
        json(res, 400, { error: "invalid_json" });
        return;
      }
      if (err?.code === "name_required") {
        json(res, 400, {
          error: "name_required",
          message: "Укажите имя в профиле",
        });
        return;
      }
      json(res, 500, {
        error: "profile_update_failed",
        message: publicErrorMessage(err, "Не удалось сохранить профиль"),
      });
    }
    return;
  }

  if (req.method === "GET" && url === "/api/agents") {
    const user = await requireUser(req, res);
    if (!user) return;
    json(res, 200, {
      agents: agentCatalog,
      orchestration: orchestrationEnabled,
    });
    return;
  }

  if (req.method === "GET" && url === "/api/models") {
    const user = await requireUser(req, res);
    if (!user) return;
    json(res, 200, { models, defaultModel });
    return;
  }

  if (req.method === "GET" && url === "/api/admin/status") {
    const user = await requireUser(req, res);
    if (!user) return;
    const db = await dbHealth({ detail: false });
    const mem = await memoryStats(user.id);
    json(res, 200, {
      ok: true,
      hasKey: Boolean(apiKey),
      model: defaultModel,
      models,
      transcribeModel,
      orchestration: orchestrationEnabled,
      consultModel,
      criticModel,
      routerModel,
      chat: chatAdmission.stats(),
      historyLimit: CHAT_HISTORY_LIMIT,
      db: {
        ok: Boolean(db.ok),
        configured: Boolean(db.configured),
      },
      memory: {
        configured: Boolean(mem?.configured),
        enabled: Boolean(mem?.enabled),
        embeddingModel: mem?.embeddingModel || null,
        dims: mem?.dims || null,
        chunks: mem?.chunks ?? null,
        profile_chunks: mem?.profile_chunks ?? null,
        chats: mem?.chats ?? null,
      },
    });
    return;
  }

  if (req.method === "GET" && url === "/api/chats") {
    const user = await requireUser(req, res);
    if (!user) return;
    if (!enforceRateLimit(req, res, "api", RATE_API, user.id)) return;
    try {
      const full = reqUrl.searchParams.get("full") === "1";
      const chats = full
        ? await listChatsFull(user.id)
        : await listChats(user.id);
      json(res, 200, { chats });
    } catch (err) {
      json(res, 500, {
        error: "db_error",
        message: publicErrorMessage(err, "Ошибка базы данных"),
      });
    }
    return;
  }

  if (req.method === "POST" && url === "/api/chats/import") {
    if (!enforceSameOrigin(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    try {
      const body = await readJson(req, MAX_CHAT_BODY_BYTES);
      const chats = Array.isArray(body?.chats) ? body.chats : [];
      const result = await importChats(user.id, chats);
      for (const chat of chats) {
        if (chat?.id) {
          indexChatMessagesBackground(user.id, chat.id, chat.messages || []);
        }
      }
      json(res, 200, result);
    } catch (err) {
      if (err instanceof SyntaxError) {
        json(res, 400, { error: "invalid_json" });
        return;
      }
      if (err?.code === "forbidden") {
        json(res, 403, { error: "forbidden" });
        return;
      }
      json(res, 500, {
        error: "db_error",
        message: publicErrorMessage(err, "Ошибка базы данных"),
      });
    }
    return;
  }

  const chatMatch = url.match(/^\/api\/chats\/([^/]+)$/);
  if (chatMatch) {
    if (req.method !== "GET" && !enforceSameOrigin(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    let chatId;
    try {
      chatId = validateChatId(decodeURIComponent(chatMatch[1]));
    } catch {
      chatId = null;
    }
    if (!chatId) {
      json(res, 400, { error: "invalid_chat_id" });
      return;
    }
    try {
      if (req.method === "GET") {
        const chatRow = await getChat(user.id, chatId);
        if (!chatRow) {
          json(res, 404, { error: "not_found" });
          return;
        }
        json(res, 200, { chat: chatRow });
        return;
      }
      if (req.method === "PUT") {
        const body = await readJson(req, MAX_CHAT_BODY_BYTES);
        const saved = await upsertChat(user.id, { ...body, id: chatId });
        indexChatMessagesBackground(user.id, chatId, body?.messages || []);
        json(res, 200, { chat: saved });
        return;
      }
      if (req.method === "DELETE") {
        const ok = await deleteChat(user.id, chatId);
        json(res, ok ? 200 : 404, ok ? { ok: true } : { error: "not_found" });
        return;
      }
      json(res, 405, { error: "method_not_allowed" });
      return;
    } catch (err) {
      if (err?.code === "payload_too_large") {
        json(res, 413, { error: "payload_too_large" });
        return;
      }
      if (err instanceof SyntaxError) {
        json(res, 400, { error: "invalid_json" });
        return;
      }
      if (err?.code === "forbidden") {
        json(res, 403, { error: "forbidden", message: "Чат принадлежит другому пользователю" });
        return;
      }
      if (err?.code === "invalid_chat_id") {
        json(res, 400, { error: "invalid_chat_id" });
        return;
      }
      json(res, 500, {
        error: "db_error",
        message: publicErrorMessage(err, "Ошибка базы данных"),
      });
      return;
    }
  }

  if (req.method === "POST" && url === "/api/chat") {
    if (!enforceSameOrigin(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    if (!enforceRateLimit(req, res, "chat", RATE_CHAT, user.id)) return;

    // Parse + validate BEFORE admission so bad requests never occupy a slot
    let chatBody;
    try {
      chatBody = await readJson(req, MAX_CHAT_BODY_BYTES);
    } catch (err) {
      if (err?.code === "payload_too_large") {
        json(res, 413, {
          error: "payload_too_large",
          message: "Слишком большой запрос",
        });
        return;
      }
      json(res, 400, { error: "invalid_json" });
      return;
    }
    if (!Array.isArray(chatBody?.messages) || !chatBody.messages.length) {
      json(res, 400, { error: "empty_messages" });
      return;
    }
    if (chatBody.model && !models.includes(stripQuotes(chatBody.model))) {
      json(res, 400, {
        error: "unknown_model",
        message: `Модель не из списка: ${models.join(", ")}`,
        models,
      });
      return;
    }
    if (chatBody.messages.length > 80) {
      json(res, 400, {
        error: "too_many_messages",
        message: "Слишком длинная история в одном запросе",
      });
      return;
    }

    const queueAbort = new AbortController();
    const onReqClose = () => {
      try {
        queueAbort.abort();
      } catch {
        /* ignore */
      }
    };
    req.on("close", onReqClose);
    const gate = await chatAdmission.acquire({ signal: queueAbort.signal });
    req.off("close", onReqClose);
    if (!gate.ok) {
      if (gate.reason === "aborted" || req.aborted || res.writableEnded) {
        if (!res.headersSent) res.end();
        return;
      }
      const retryAfterSec =
        gate.reason === "timeout"
          ? Math.ceil(CHAT_QUEUE_WAIT_MS / 1000)
          : 3;
      res.setHeader("Retry-After", String(retryAfterSec));
      json(res, 429, {
        error: "chat_busy",
        message:
          gate.reason === "queue_full"
            ? "Очередь к модели переполнена. Повторите через пару секунд."
            : "Долгое ожидание в очереди. Повторите запрос.",
        reason: gate.reason,
        ...chatAdmission.stats(),
      });
      return;
    }
    try {
      await chat(req, res, { shed: gate.shed || "none", body: chatBody });
    } finally {
      chatAdmission.release();
    }
    return;
  }

  if (req.method === "POST" && url === "/api/transcribe") {
    if (!enforceSameOrigin(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    if (!enforceRateLimit(req, res, "transcribe", RATE_TRANSCRIBE, user.id)) {
      return;
    }
    await transcribe(req, res);
    return;
  }

  if (req.method === "GET") {
    await serveStatic(req, res);
    return;
  }

  applySecurityHeaders(res);
  res.writeHead(405).end("Method not allowed");
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function bootDbWithRetry(attempts = 12, delayMs = 1000) {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const ready = await initDb();
      if (ready?.ok) {
        console.log(`Postgres: ready (attempt ${i}/${attempts})`);
        return true;
      }
      lastErr = new Error(ready?.reason || "init_not_ok");
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err);
      const retryable =
        /starting up|ECONNREFUSED|connection refused|timeout|the database system is/i.test(
          msg
        );
      console.warn(
        `Postgres init attempt ${i}/${attempts} failed: ${msg.slice(0, 200)}`
      );
      if (!retryable && i >= 3) break;
    }
    if (i < attempts) await sleep(delayMs);
  }
  console.error(
    "Postgres init failed after retries:",
    String(lastErr?.message || lastErr)
  );
  return false;
}

let sessionCleanupTimer = null;
let rateSweepTimer = null;
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down (${signal})…`);
  if (sessionCleanupTimer) clearInterval(sessionCleanupTimer);
  if (rateSweepTimer) clearInterval(rateSweepTimer);

  await new Promise((resolve) => {
    server.close(() => resolve());
    setTimeout(resolve, 8000);
  });

  try {
    await closeDb();
  } catch (err) {
    console.warn("DB close:", String(err?.message || err).slice(0, 200));
  }
  process.exit(0);
}

async function boot() {
  if (!apiKey) {
    console.warn("AI_API_KEY is missing — add it to .env");
  }
  if (dbEnabled()) {
    const ok = await bootDbWithRetry();
    if (ok) {
      backfillMemoryBackground();
      try {
        await deleteExpiredSessions();
      } catch (err) {
        console.warn(
          "Session cleanup on boot failed:",
          String(err?.message || err).slice(0, 200)
        );
      }
      sessionCleanupTimer = setInterval(() => {
        deleteExpiredSessions().catch((err) => {
          console.warn(
            "Session cleanup failed:",
            String(err?.message || err).slice(0, 200)
          );
        });
      }, 60 * 60 * 1000);
      if (typeof sessionCleanupTimer.unref === "function") {
        sessionCleanupTimer.unref();
      }
    }
  } else {
    console.warn("DATABASE_URL missing — chats stay in browser only");
  }

  rateSweepTimer = setInterval(() => sweepRateLimits(), 30 * 60 * 1000);
  if (typeof rateSweepTimer.unref === "function") rateSweepTimer.unref();

  const reg = await registrationAllowed().catch(() => ({
    allowed: false,
    mode: registerMode(),
  }));

  server.listen(port, host, () => {
    console.log(`Main chat → http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`);
    console.log(`Listen: ${host}:${port}`);
    console.log(`Models: ${models.join(", ")}`);
    console.log(`Orchestration: ${orchestrationEnabled ? "on" : "off"}`);
    console.log(`Consult: ${consultModel}`);
    console.log(`Critic: ${criticModel}`);
    console.log(`Transcribe: ${transcribeModel}`);
    console.log(`Memory: ${memoryEnabled() ? "on" : "off"} (${embeddingModel()})`);
    console.log(
      `Register: ${reg.mode}${reg.allowed ? " (open)" : " (closed)"}`
    );
    console.log(
      `Chat admission: concurrency=${CHAT_CONCURRENCY} queue=${CHAT_QUEUE} waitMs=${CHAT_QUEUE_WAIT_MS}`
    );
    console.log(`Chat history limit: ${CHAT_HISTORY_LIMIT}`);
    console.log(`Trust proxy: ${trustProxy ? "on" : "off"}`);
  });

  // Long-lived SSE — do not kill open chat streams
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 65_000;

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

boot().catch((err) => {
  console.error(err);
  process.exit(1);
});
