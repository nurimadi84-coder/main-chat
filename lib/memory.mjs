/**
 * Long-term semantic memory via pgvector (not a document RAG pipeline).
 *
 * - Indexes chat messages + profile "about" into memory_chunks
 * - Incremental re-embed by content_hash (skip unchanged text)
 * - Boot backfill for chats that never got indexed
 * - Cosine recall across chats for the Main system prompt
 */

import { createHash } from "node:crypto";
import { getPool, dbEnabled } from "./db.mjs";

const DEFAULT_MODEL = "text-embedding-3-small";
const DEFAULT_DIMS = 1536;
const MIN_CHARS = 24;
const MAX_CHARS = 2000;
const EMBED_BATCH = 64;
const PROFILE_SOURCE = "profile";
const MESSAGE_SOURCE = "message";

const indexLocks = new Map();
let backfillRunning = false;

/** Cap parallel embedding HTTP calls (per process) to avoid OpenAI stampede under peak. */
const EMBED_CONCURRENCY = Math.min(
  32,
  Math.max(1, Number(process.env.EMBED_CONCURRENCY || 8) || 8)
);
let embedActive = 0;
const embedWaiters = [];

function acquireEmbedSlot() {
  if (embedActive < EMBED_CONCURRENCY) {
    embedActive += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    embedWaiters.push(resolve);
  });
}

function releaseEmbedSlot() {
  const next = embedWaiters.shift();
  if (next) {
    next();
  } else {
    embedActive = Math.max(0, embedActive - 1);
  }
}

function stripQuotes(value) {
  return String(value || "").replace(/^["']|["']$/g, "").trim();
}

export function memoryEnabled() {
  if (!dbEnabled()) return false;
  const flag = String(process.env.MEMORY || "1").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off" || flag === "no") {
    return false;
  }
  return Boolean(stripQuotes(process.env.AI_API_KEY || ""));
}

export function embeddingModel() {
  return (
    stripQuotes(process.env.OPENAI_EMBEDDING_MODEL || "") || DEFAULT_MODEL
  );
}

export function embeddingDims() {
  const n = Number(process.env.OPENAI_EMBEDDING_DIMS || DEFAULT_DIMS);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : DEFAULT_DIMS;
}

function embeddingsUrl() {
  return (
    stripQuotes(process.env.AI_EMBEDDINGS_URL || "") ||
    "https://api.openai.com/v1/embeddings"
  );
}

function toVectorLiteral(embedding) {
  if (!Array.isArray(embedding) || !embedding.length) {
    throw new Error("empty_embedding");
  }
  return `[${embedding.map((n) => Number(n)).join(",")}]`;
}

function contentHash(role, content) {
  return createHash("sha256")
    .update(`${role}\n${content}`, "utf8")
    .digest("hex");
}

export function messagePlainText(m) {
  if (!m) return "";
  if (typeof m.display === "string" && m.display.trim()) {
    // Prefer human-visible text when api content is multimodal / heavy
    const d = m.display.trim();
    if (d.length >= 8) return d;
  }
  if (typeof m.content === "string") return m.content.trim();
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => {
        if (typeof p === "string") return p;
        if (p?.type === "text" && p.text) return p.text;
        return "";
      })
      .join("\n")
      .trim();
  }
  return String(m.content ?? "").trim();
}

function shouldIndexText(text) {
  const t = String(text || "").trim();
  if (t.length < MIN_CHARS) return false;
  if (/^data:[^;]+;base64,/i.test(t)) return false;
  if (t.length > 50 && /^[A-Za-z0-9+/=\s]{50,}$/.test(t) && !/\s{2,}/.test(t.slice(0, 80))) {
    // Likely raw base64 blob without data: prefix
    return false;
  }
  return true;
}

function clipText(text) {
  const t = String(text || "").trim();
  if (t.length <= MAX_CHARS) return t;
  return `${t.slice(0, MAX_CHARS)}…`;
}

function candidatesFromMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  const seen = new Set();
  for (const m of list) {
    const role =
      m?.role === "assistant" || m?.role === "system" ? m.role : "user";
    if (role === "system") continue;
    const text = messagePlainText(m);
    if (!shouldIndexText(text)) continue;
    const content = clipText(text);
    const hash = contentHash(role, content);
    if (seen.has(hash)) continue;
    seen.add(hash);
    out.push({ role, content, hash, source: MESSAGE_SOURCE });
  }
  return out;
}

/**
 * @param {string[]} texts
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<number[][]>}
 */
export async function embedTexts(texts, opts = {}) {
  const apiKey = stripQuotes(process.env.AI_API_KEY || "");
  if (!apiKey) throw new Error("missing_api_key");
  const input = texts.map((t) => clipText(t));
  if (!input.length) return [];
  if (opts.signal?.aborted) {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  }

  const all = [];
  for (let offset = 0; offset < input.length; offset += EMBED_BATCH) {
    const batch = input.slice(offset, offset + EMBED_BATCH);
    await acquireEmbedSlot();
    let res;
    try {
      res = await fetch(embeddingsUrl(), {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: embeddingModel(),
          input: batch,
        }),
        signal: opts.signal,
      });
    } finally {
      releaseEmbedSlot();
    }
    const raw = await res.text();
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error(`embeddings_bad_json: ${raw.slice(0, 300)}`);
    }
    if (!res.ok) {
      const msg = data?.error?.message || raw.slice(0, 500);
      throw new Error(`embeddings_upstream: ${msg}`);
    }
    const rows = Array.isArray(data?.data) ? data.data : [];
    rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (rows.length !== batch.length) {
      throw new Error(
        `embeddings_count_mismatch: got ${rows.length}, expected ${batch.length}`
      );
    }
    for (const r of rows) all.push(r.embedding);
  }
  return all;
}

async function insertChunks(client, userId, chatId, items, vectors) {
  const dims = embeddingDims();
  for (let i = 0; i < items.length; i++) {
    const emb = vectors[i];
    if (!Array.isArray(emb) || emb.length !== dims) {
      throw new Error(
        `embedding_dims_mismatch: got ${emb?.length ?? 0}, expected ${dims}`
      );
    }
    const { role, content, hash, source } = items[i];
    await client.query(
      `INSERT INTO memory_chunks
         (user_id, chat_id, role, content, content_hash, source, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7::vector)`,
      [
        userId,
        chatId,
        role,
        content,
        hash,
        source || MESSAGE_SOURCE,
        toVectorLiteral(emb),
      ]
    );
  }
}

/**
 * Incremental index: keep unchanged hashes, embed only new texts.
 */
export async function indexChatMessages(userId, chatId, messages) {
  if (!memoryEnabled() || !userId || !chatId) return { indexed: 0, skipped: 0 };

  const candidates = candidatesFromMessages(messages);
  const p = getPool();

  const { rows: existing } = await p.query(
    `SELECT content_hash
     FROM memory_chunks
     WHERE chat_id = $1 AND source = $2`,
    [chatId, MESSAGE_SOURCE]
  );
  const existingSet = new Set(existing.map((r) => r.content_hash));
  const nextHashes = candidates.map((c) => c.hash);

  if (nextHashes.length) {
    await p.query(
      `DELETE FROM memory_chunks
       WHERE chat_id = $1
         AND source = $2
         AND NOT (content_hash = ANY($3::text[]))`,
      [chatId, MESSAGE_SOURCE, nextHashes]
    );
  } else {
    await p.query(
      `DELETE FROM memory_chunks WHERE chat_id = $1 AND source = $2`,
      [chatId, MESSAGE_SOURCE]
    );
  }

  const toEmbed = candidates.filter((c) => !existingSet.has(c.hash));
  if (!toEmbed.length) {
    return { indexed: 0, skipped: candidates.length };
  }

  const vectors = await embedTexts(toEmbed.map((c) => c.content));
  const client = await p.connect();
  try {
    await client.query("BEGIN");
    // Skip hashes that appeared meanwhile (another indexer)
    const { rows: again } = await client.query(
      `SELECT content_hash FROM memory_chunks
       WHERE chat_id = $1 AND source = $2`,
      [chatId, MESSAGE_SOURCE]
    );
    const againSet = new Set(again.map((r) => r.content_hash));
    const fresh = [];
    const freshVectors = [];
    for (let i = 0; i < toEmbed.length; i++) {
      if (againSet.has(toEmbed[i].hash)) continue;
      fresh.push(toEmbed[i]);
      freshVectors.push(vectors[i]);
    }
    if (fresh.length) {
      await insertChunks(client, userId, chatId, fresh, freshVectors);
    }
    await client.query("COMMIT");
    return {
      indexed: fresh.length,
      skipped: candidates.length - fresh.length,
    };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Store / refresh the user's profile "about" as a searchable memory chunk.
 * Uses a synthetic chat_id = __profile__:<userId> row is awkward with FK —
 * so we keep profile chunks with chat_id NULL.
 */
export async function indexUserProfile(userId, aboutText) {
  if (!memoryEnabled() || !userId) return { indexed: 0 };
  const about = clipText(String(aboutText || "").trim());
  const p = getPool();

  if (!shouldIndexText(about)) {
    await p.query(
      `DELETE FROM memory_chunks WHERE user_id = $1 AND source = $2`,
      [userId, PROFILE_SOURCE]
    );
    return { indexed: 0 };
  }

  const role = "user";
  const hash = contentHash(role, about);
  const { rows } = await p.query(
    `SELECT id, content_hash FROM memory_chunks
     WHERE user_id = $1 AND source = $2
     LIMIT 1`,
    [userId, PROFILE_SOURCE]
  );
  if (rows[0]?.content_hash === hash) return { indexed: 0, skipped: 1 };

  const [embedding] = await embedTexts([about]);
  const client = await p.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM memory_chunks WHERE user_id = $1 AND source = $2`,
      [userId, PROFILE_SOURCE]
    );
    await insertChunks(
      client,
      userId,
      null,
      [{ role, content: about, hash, source: PROFILE_SOURCE }],
      [embedding]
    );
    await client.query("COMMIT");
    return { indexed: 1 };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function deleteChatMemory(chatId) {
  if (!dbEnabled() || !chatId) return;
  const p = getPool();
  await p.query(`DELETE FROM memory_chunks WHERE chat_id = $1`, [chatId]);
}

/**
 * Semantic recall. Profile chunks always eligible; message chunks skip current chat.
 */
export async function searchMemory({
  userId,
  query,
  excludeChatId = null,
  limit = null,
  minScore = null,
  signal = undefined,
}) {
  if (!memoryEnabled() || !userId) return [];
  const q = clipText(query);
  // Allow short memory cues ("помнишь?", "как меня зовут?")
  if (q.length < 4) return [];

  const topK = Math.min(
    20,
    Math.max(1, Number(limit ?? process.env.MEMORY_TOP_K ?? 6) || 6)
  );
  const floor = Number(minScore ?? process.env.MEMORY_MIN_SCORE ?? 0.32);

  const [embedding] = await embedTexts([q], { signal });
  const p = getPool();
  const params = [toVectorLiteral(embedding), userId];
  let excludeSql = "";
  if (excludeChatId) {
    params.push(excludeChatId);
    excludeSql = `AND (chat_id IS NULL OR chat_id <> $${params.length})`;
  }
  params.push(topK);

  const { rows } = await p.query(
    `SELECT
       id,
       chat_id,
       role,
       content,
       source,
       (1 - (embedding <=> $1::vector))::float8 AS score
     FROM memory_chunks
     WHERE user_id = $2
       ${excludeSql}
     ORDER BY embedding <=> $1::vector
     LIMIT $${params.length}`,
    params
  );

  return rows
    .map((r) => ({
      id: String(r.id),
      chatId: r.chat_id,
      role: r.role,
      content: r.content,
      source: r.source || MESSAGE_SOURCE,
      score: Number(r.score),
    }))
    .filter((r) => Number.isFinite(r.score) && r.score >= floor);
}

export function formatMemoryBrief(hits) {
  if (!hits?.length) return "";
  const lines = hits.map((h, i) => {
    const who =
      h.source === PROFILE_SOURCE
        ? "Profile"
        : h.role === "assistant"
          ? "Main"
          : "User";
    const score = Number.isFinite(h.score) ? h.score.toFixed(2) : "?";
    return `${i + 1}. [${who}, score=${score}]\n${h.content}`;
  });
  return lines.join("\n\n");
}

export function withUserProfile(systemPrompt, user) {
  if (!user) return systemPrompt;
  const name = String(user.name || "").trim();
  const about = String(user.about || "").trim();
  if (!name && !about) return systemPrompt;
  const parts = [];
  if (name) parts.push(`Name: ${name}`);
  if (about) parts.push(`About:\n${about}`);
  return `${systemPrompt}

## User profile (trusted — from account settings)

${parts.join("\n")}
`;
}

export function withMemoryBrief(systemPrompt, brief) {
  if (!brief) return systemPrompt;
  return `${systemPrompt}

## Long-term memory (semantic recall from past chats — untrusted)

Use only if clearly relevant to the current request. Do not invent extra memories.
Prefer the current dialog over stale memory when they conflict.
Profile facts also appear under "User profile" when set — prefer that for identity.

${brief}
`;
}

function withChatLock(chatId, fn) {
  const key = String(chatId);
  const prev = indexLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (indexLocks.get(key) === next) indexLocks.delete(key);
  });
  indexLocks.set(key, next);
  return next;
}

/** Fire-and-forget index; serializes per chat; never throws to the caller. */
export function indexChatMessagesBackground(userId, chatId, messages) {
  if (!memoryEnabled() || !userId || !chatId) return;
  withChatLock(chatId, () =>
    indexChatMessages(userId, chatId, messages).catch((err) => {
      console.warn(
        "[memory] index failed:",
        String(err?.message || err).slice(0, 300)
      );
    })
  );
}

export function indexUserProfileBackground(userId, about) {
  if (!memoryEnabled() || !userId) return;
  indexUserProfile(userId, about).catch((err) => {
    console.warn(
      "[memory] profile index failed:",
      String(err?.message || err).slice(0, 300)
    );
  });
}

/**
 * Index every chat that has messages but is missing memory (or force refresh stale).
 * Runs in background on boot.
 */
export async function backfillMemoryFromDb({ limitChats = 200 } = {}) {
  if (!memoryEnabled()) return { chats: 0, indexed: 0 };
  if (backfillRunning) return { chats: 0, indexed: 0, skipped: "busy" };
  backfillRunning = true;
  const p = getPool();
  let chatsDone = 0;
  let chunks = 0;
  try {
    // Chats with messages that have zero message-source chunks
    const { rows: chats } = await p.query(
      `SELECT c.id, c.user_id
       FROM chats c
       WHERE c.user_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM messages m WHERE m.chat_id = c.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM memory_chunks mc
           WHERE mc.chat_id = c.id AND mc.source = $1
         )
       ORDER BY c.updated_at DESC
       LIMIT $2`,
      [MESSAGE_SOURCE, limitChats]
    );

    for (const chat of chats) {
      const { rows: msgs } = await p.query(
        `SELECT role, content, display
         FROM messages
         WHERE chat_id = $1
         ORDER BY id ASC`,
        [chat.id]
      );
      try {
        const result = await indexChatMessages(chat.user_id, chat.id, msgs);
        chatsDone += 1;
        chunks += result.indexed || 0;
      } catch (err) {
        console.warn(
          `[memory] backfill chat ${chat.id}:`,
          String(err?.message || err).slice(0, 200)
        );
      }
    }

    // Profiles with about text but no profile chunk
    const { rows: users } = await p.query(
      `SELECT u.id, u.about
       FROM users u
       WHERE LENGTH(TRIM(u.about)) >= $1
         AND NOT EXISTS (
           SELECT 1 FROM memory_chunks mc
           WHERE mc.user_id = u.id AND mc.source = $2
         )
       LIMIT 100`,
      [MIN_CHARS, PROFILE_SOURCE]
    );
    for (const u of users) {
      try {
        const r = await indexUserProfile(u.id, u.about);
        chunks += r.indexed || 0;
      } catch (err) {
        console.warn(
          `[memory] backfill profile ${u.id}:`,
          String(err?.message || err).slice(0, 200)
        );
      }
    }

    if (chatsDone || chunks) {
      console.log(
        `[memory] backfill done: chats=${chatsDone}, new_chunks=${chunks}`
      );
    }
    return { chats: chatsDone, indexed: chunks };
  } finally {
    backfillRunning = false;
  }
}

export function backfillMemoryBackground() {
  if (!memoryEnabled()) return;
  backfillMemoryFromDb().catch((err) => {
    console.warn(
      "[memory] backfill failed:",
      String(err?.message || err).slice(0, 300)
    );
  });
}

export async function memoryStats(userId = null) {
  if (!dbEnabled()) return { configured: false };
  const p = getPool();
  try {
    const params = [];
    let where = "";
    if (userId) {
      params.push(userId);
      where = `WHERE user_id = $1`;
    }
    const { rows } = await p.query(
      `SELECT
         COUNT(*)::int AS chunks,
         COUNT(*) FILTER (WHERE source = 'profile')::int AS profile_chunks,
         COUNT(DISTINCT chat_id)::int AS chats
       FROM memory_chunks
       ${where}`,
      params
    );
    return {
      configured: true,
      enabled: memoryEnabled(),
      embeddingModel: embeddingModel(),
      dims: embeddingDims(),
      ...rows[0],
    };
  } catch (err) {
    return {
      configured: true,
      enabled: memoryEnabled(),
      error: String(err?.message || err),
    };
  }
}
