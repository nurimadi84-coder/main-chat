import { randomBytes } from "node:crypto";
import pg from "pg";
import {
  hashPassword,
  hashSessionToken,
  newSessionToken,
  normalizeEmail,
  sessionExpiryDate,
  verifyPassword,
} from "./auth.mjs";

const { Pool } = pg;

let pool = null;

function databaseUrl() {
  const raw = String(process.env.DATABASE_URL || "").trim();
  return raw.replace(/^["']|["']$/g, "");
}

export function dbEnabled() {
  return Boolean(databaseUrl());
}

export function getPool() {
  if (!dbEnabled()) return null;
  if (!pool) {
    const max = Math.min(
      80,
      Math.max(5, Number(process.env.PG_POOL_MAX || 40) || 40)
    );
    pool = new Pool({
      connectionString: databaseUrl(),
      max,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on("error", (err) => {
      console.warn("[db] pool error:", String(err?.message || err).slice(0, 200));
    });
  }
  return pool;
}

function memoryVectorDims() {
  const dims = Number(process.env.OPENAI_EMBEDDING_DIMS || 1536);
  return Number.isFinite(dims) && dims > 0 ? Math.trunc(dims) : 1536;
}

/**
 * Create / migrate memory_chunks for the configured embedding dims.
 * If dims change, the table is rebuilt (embeddings must be re-backfilled).
 */
async function ensureMemorySchema(client) {
  const vectorDims = memoryVectorDims();

  const { rows: exists } = await client.query(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'memory_chunks'`
  );

  if (exists[0]) {
    const { rows: dimRows } = await client.query(
      `SELECT a.atttypmod AS typmod
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = 'memory_chunks'
         AND a.attname = 'embedding'
         AND NOT a.attisdropped`
    );
    // pgvector stores dims as atttypmod; for vector(N) typmod is N+4 in some versions,
    // but vector reports typmod as N directly in recent pgvector — detect via format_type.
    const { rows: fmt } = await client.query(
      `SELECT format_type(a.atttypid, a.atttypmod) AS ft
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = 'memory_chunks'
         AND a.attname = 'embedding'
         AND NOT a.attisdropped`
    );
    const ft = String(fmt[0]?.ft || "");
    const match = ft.match(/vector\((\d+)\)/i);
    const currentDims = match ? Number(match[1]) : null;
    void dimRows;

    if (currentDims != null && currentDims !== vectorDims) {
      console.warn(
        `[db] memory embedding dims ${currentDims} → ${vectorDims}; rebuilding memory_chunks`
      );
      await client.query(`DROP TABLE IF EXISTS memory_chunks CASCADE`);
    }
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS memory_chunks (
      id BIGSERIAL PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'message'
        CHECK (source IN ('message', 'profile')),
      embedding vector(${vectorDims}) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Migrate older installs that created NOT NULL chat_id / missing columns
  try {
    await client.query(
      `ALTER TABLE memory_chunks ALTER COLUMN chat_id DROP NOT NULL`
    );
  } catch {
    /* already nullable */
  }
  await client.query(
    `ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS content_hash TEXT NOT NULL DEFAULT ''`
  );
  await client.query(
    `ALTER TABLE memory_chunks ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'message'`
  );
  // Legacy rows without hashes cannot participate in incremental index — drop so backfill re-embeds
  await client.query(
    `DELETE FROM memory_chunks WHERE content_hash IS NULL OR content_hash = ''`
  );

  await client.query(`
    CREATE INDEX IF NOT EXISTS memory_chunks_user_idx
    ON memory_chunks (user_id)
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS memory_chunks_chat_idx
    ON memory_chunks (chat_id)
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS memory_chunks_hash_chat_idx
    ON memory_chunks (chat_id, content_hash)
  `);
  await client.query(`
    CREATE INDEX IF NOT EXISTS memory_chunks_user_source_idx
    ON memory_chunks (user_id, source)
  `);

  try {
    await client.query(`
      CREATE INDEX IF NOT EXISTS memory_chunks_embedding_hnsw
      ON memory_chunks
      USING hnsw (embedding vector_cosine_ops)
    `);
  } catch (err) {
    console.warn(
      "[db] hnsw index skipped:",
      String(err?.message || err).slice(0, 200)
    );
  }
}

export async function initDb() {
  const p = getPool();
  if (!p) return { ok: false, reason: "DATABASE_URL missing" };
  const client = await p.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);
      CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions (expires_at);

      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL DEFAULT 'Новый чат',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS messages (
        id BIGSERIAL PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
        content TEXT NOT NULL DEFAULT '',
        display TEXT,
        previews JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS messages_chat_id_idx ON messages (chat_id, id);
    `);

    // Sessions are sha256(token) hex (64 chars). Drop legacy plaintext rows (force re-login).
    await client.query(`
      DELETE FROM sessions
      WHERE length(token) <> 64
         OR token !~ '^[0-9a-f]+$'
    `);

    await client.query(`
      ALTER TABLE chats ADD COLUMN IF NOT EXISTS user_id TEXT REFERENCES users(id) ON DELETE CASCADE
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS chats_user_updated_idx
      ON chats (user_id, updated_at DESC)
    `);
    await client.query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS about TEXT NOT NULL DEFAULT ''
    `);

    // pgvector long-term memory (requires pgvector image / extension)
    await client.query(`CREATE EXTENSION IF NOT EXISTS vector`);
    await ensureMemorySchema(client);

    await client.query("SELECT 1");
    return { ok: true };
  } finally {
    client.release();
  }
}

/** Strip credentials from driver errors before they leave the process. */
export function sanitizeDbError(err) {
  let msg = String(err?.message || err || "db_error").slice(0, 240);
  msg = msg.replace(/postgres(?:ql)?:\/\/[^\s)'"]+/gi, "postgres://***");
  msg = msg.replace(/(password|pwd)\s*=\s*[^\s;,)]+/gi, "$1=***");
  msg = msg.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer ***");
  return msg;
}

export async function dbHealth({ detail = false } = {}) {
  if (!dbEnabled()) return { ok: false, configured: false };
  try {
    const p = getPool();
    await p.query("SELECT 1");
    return { ok: true, configured: true };
  } catch (err) {
    const out = { ok: false, configured: true };
    if (detail) out.error = sanitizeDbError(err);
    return out;
  }
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name || row.email,
    about: row.about != null ? String(row.about) : "",
    createdAt: new Date(row.created_at).getTime(),
  };
}

export async function countUsers() {
  const p = getPool();
  if (!p) return 0;
  const { rows } = await p.query(`SELECT COUNT(*)::int AS n FROM users`);
  return Number(rows[0]?.n || 0);
}

export async function createUser({ email, password, name }) {
  const p = getPool();
  const id = cryptoRandomId("u_");
  const { salt, hash } = await hashPassword(password);
  try {
    const { rows } = await p.query(
      `INSERT INTO users (id, email, name, about, password_hash, password_salt)
       VALUES ($1, $2, $3, '', $4, $5)
       RETURNING id, email, name, about, created_at`,
      [id, normalizeEmail(email), name, hash, salt]
    );
    return publicUser(rows[0]);
  } catch (err) {
    if (err?.code === "23505") {
      const e = new Error("email_taken");
      e.code = "email_taken";
      throw e;
    }
    throw err;
  }
}

export async function authenticateUser(email, password) {
  const p = getPool();
  const { rows } = await p.query(
    `SELECT id, email, name, about, password_hash, password_salt, created_at
     FROM users WHERE email = $1`,
    [normalizeEmail(email)]
  );
  const row = rows[0];
  if (!row) return null;
  if (!(await verifyPassword(password, row.password_salt, row.password_hash))) {
    return null;
  }
  return publicUser(row);
}

export async function createSession(userId) {
  const p = getPool();
  const token = newSessionToken();
  const tokenHash = hashSessionToken(token);
  const expiresAt = sessionExpiryDate();
  await p.query(
    `INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)`,
    [tokenHash, userId, expiresAt]
  );
  return { token, expiresAt };
}

export async function getUserBySessionToken(token) {
  if (!token) return null;
  const p = getPool();
  const tokenHash = hashSessionToken(token);
  const { rows } = await p.query(
    `SELECT u.id, u.email, u.name, u.about, u.created_at, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = $1`,
    [tokenHash]
  );
  const row = rows[0];
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await p.query(`DELETE FROM sessions WHERE token = $1`, [tokenHash]);
    return null;
  }
  return publicUser(row);
}

export async function deleteSession(token) {
  if (!token) return;
  const p = getPool();
  await p.query(`DELETE FROM sessions WHERE token = $1`, [
    hashSessionToken(token),
  ]);
}

export async function updateUserProfile(userId, { name, about }) {
  const p = getPool();
  const nextName = String(name || "").trim().slice(0, 80);
  const nextAbout = String(about ?? "").trim().slice(0, 4000);
  if (!nextName) {
    const err = new Error("name_required");
    err.code = "name_required";
    throw err;
  }
  const { rows } = await p.query(
    `UPDATE users
     SET name = $2, about = $3
     WHERE id = $1
     RETURNING id, email, name, about, created_at`,
    [userId, nextName, nextAbout]
  );
  return publicUser(rows[0]);
}

export async function deleteExpiredSessions() {
  const p = getPool();
  await p.query(`DELETE FROM sessions WHERE expires_at < NOW()`);
}

function cryptoRandomId(prefix) {
  return prefix + randomBytes(12).toString("hex");
}

function rowToChat(row, messages = undefined) {
  const chat = {
    id: row.id,
    title: row.title,
    updatedAt: new Date(row.updated_at).getTime(),
    createdAt: new Date(row.created_at).getTime(),
    preview: row.preview != null ? String(row.preview) : undefined,
    messageCount:
      row.message_count != null ? Number(row.message_count) : undefined,
  };
  if (messages !== undefined) chat.messages = messages;
  return chat;
}

function rowToMessage(row) {
  return {
    id: String(row.id),
    role: row.role,
    content: row.content,
    display: row.display ?? undefined,
    previews: row.previews ?? undefined,
    createdAt: row.created_at
      ? new Date(row.created_at).getTime()
      : undefined,
  };
}

export async function listChats(userId) {
  const p = getPool();
  // LATERAL preview (1 row via index) + pre-aggregated counts for this user's chats only
  const { rows } = await p.query(
    `SELECT
       c.id,
       c.title,
       c.created_at,
       c.updated_at,
       LEFT(COALESCE(NULLIF(last_m.display, ''), last_m.content), 140) AS preview,
       COALESCE(cnt.n, 0)::int AS message_count
     FROM chats c
     LEFT JOIN LATERAL (
       SELECT m.display, m.content
       FROM messages m
       WHERE m.chat_id = c.id
       ORDER BY m.id DESC
       LIMIT 1
     ) last_m ON TRUE
     LEFT JOIN (
       SELECT m.chat_id, COUNT(*)::int AS n
       FROM messages m
       INNER JOIN chats c2 ON c2.id = m.chat_id
       WHERE c2.user_id = $1
       GROUP BY m.chat_id
     ) cnt ON cnt.chat_id = c.id
     WHERE c.user_id = $1
     ORDER BY c.updated_at DESC`,
    [userId]
  );
  return rows.map((r) => rowToChat(r));
}

export async function getChat(userId, id) {
  const p = getPool();
  const chatRes = await p.query(
    `SELECT id, title, created_at, updated_at
     FROM chats
     WHERE id = $1 AND user_id = $2`,
    [id, userId]
  );
  if (!chatRes.rows[0]) return null;
  const msgRes = await p.query(
    `SELECT id, role, content, display, previews, created_at
     FROM messages
     WHERE chat_id = $1
     ORDER BY id ASC`,
    [id]
  );
  return rowToChat(chatRes.rows[0], msgRes.rows.map(rowToMessage));
}

export async function listChatsFull(userId) {
  const chats = await listChats(userId);
  const out = [];
  for (const c of chats) {
    const full = await getChat(userId, c.id);
    if (full) out.push(full);
  }
  return out;
}

/** Safe client-provided chat ids (no path tricks / oversized keys). */
export function validateChatId(raw) {
  const id = String(raw || "").trim();
  if (!id || id.length > 80) return null;
  if (!/^[A-Za-z0-9_.:-]+$/.test(id)) return null;
  return id;
}

export async function upsertChat(userId, chat) {
  const p = getPool();
  const id = validateChatId(chat.id);
  if (!id) {
    const err = new Error("invalid_chat_id");
    err.code = "invalid_chat_id";
    throw err;
  }
  const title = String(chat.title || "Новый чат").slice(0, 200);
  const updatedAt = chat.updatedAt ? new Date(chat.updatedAt) : new Date();
  const messages = Array.isArray(chat.messages) ? chat.messages.slice(0, 500) : [];

  const client = await p.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query(
      `SELECT id, user_id FROM chats WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (existing.rows[0] && existing.rows[0].user_id !== userId) {
      const err = new Error("forbidden");
      err.code = "forbidden";
      throw err;
    }

    await client.query(
      `INSERT INTO chats (id, user_id, title, created_at, updated_at)
       VALUES ($1, $2, $3, NOW(), $4)
       ON CONFLICT (id) DO UPDATE SET
         title = EXCLUDED.title,
         updated_at = EXCLUDED.updated_at,
         user_id = COALESCE(chats.user_id, EXCLUDED.user_id)
       WHERE chats.user_id IS NULL OR chats.user_id = $2`,
      [id, userId, title, updatedAt]
    );

    const owned = await client.query(
      `SELECT id FROM chats WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (!owned.rows[0]) {
      const err = new Error("forbidden");
      err.code = "forbidden";
      throw err;
    }

    await client.query(`DELETE FROM messages WHERE chat_id = $1`, [id]);
    if (messages.length) {
      // Single multi-row INSERT — avoids N round-trips under concurrent saves
      const roles = [];
      const contents = [];
      const displays = [];
      const previews = [];
      for (const m of messages) {
        const role =
          m.role === "assistant" || m.role === "system" ? m.role : "user";
        roles.push(role);
        contents.push(
          typeof m.content === "string" ? m.content : String(m.display || "")
        );
        displays.push(m.display != null ? String(m.display) : null);
        previews.push(
          m.previews != null ? JSON.stringify(m.previews) : null
        );
      }
      await client.query(
        `INSERT INTO messages (chat_id, role, content, display, previews)
         SELECT $1, r, c, d, p::jsonb
         FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[])
           AS t(r, c, d, p)`,
        [id, roles, contents, displays, previews]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  return getChat(userId, id);
}

export async function deleteChat(userId, id) {
  const p = getPool();
  const { rowCount } = await p.query(
    `DELETE FROM chats WHERE id = $1 AND user_id = $2`,
    [id, userId]
  );
  return rowCount > 0;
}

export async function importChats(userId, chats) {
  const list = Array.isArray(chats) ? chats.slice(0, 100) : [];
  let imported = 0;
  for (const chat of list) {
    if (!validateChatId(chat?.id)) continue;
    await upsertChat(userId, chat);
    imported += 1;
  }
  return { imported };
}

export async function closeDb() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
