/**
 * Micro-benchmark: sequential INSERT vs UNNEST batch (same shape as upsertChat).
 * Runs only when DATABASE_URL is reachable.
 * Prefer: docker compose exec -T main-chat node /tmp/bench-upsert.mjs
 * (DATABASE_URL already in container env — no dotenv required.)
 */
import pg from "pg";

const url = String(process.env.DATABASE_URL || "").replace(/^["']|["']$/g, "");
if (!url) {
  console.log(JSON.stringify({ skipped: true, reason: "no DATABASE_URL" }));
  process.exit(0);
}

const pool = new pg.Pool({ connectionString: url, max: 5 });
const N = Number(process.env.BENCH_MSGS || 40);
const chatId = `bench_${Date.now()}`;
const userId = `bench_user_${Date.now()}`;

function ms(t0) {
  return Number((performance.now() - t0).toFixed(2));
}

try {
  await pool.query(`SELECT 1`);
} catch (err) {
  console.log(
    JSON.stringify({
      skipped: true,
      reason: String(err?.message || err).slice(0, 160),
    })
  );
  await pool.end();
  process.exit(0);
}

const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query(
    `INSERT INTO users (id, email, name, password_hash, password_salt)
     VALUES ($1, $2, 'bench', 'x', 'y')
     ON CONFLICT DO NOTHING`,
    [userId, `${userId}@bench.local`]
  );
  await client.query(
    `INSERT INTO chats (id, user_id, title) VALUES ($1, $2, 'bench')
     ON CONFLICT (id) DO NOTHING`,
    [chatId, userId]
  );

  const roles = Array.from({ length: N }, () => "user");
  const contents = Array.from({ length: N }, (_, i) => `msg ${i} `.repeat(8));
  const displays = Array.from({ length: N }, () => null);
  const previews = Array.from({ length: N }, () => null);

  // Sequential
  await client.query(`DELETE FROM messages WHERE chat_id = $1`, [chatId]);
  const tSeq = performance.now();
  for (let i = 0; i < N; i++) {
    await client.query(
      `INSERT INTO messages (chat_id, role, content, display, previews)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [chatId, roles[i], contents[i], displays[i], previews[i]]
    );
  }
  const sequentialMs = ms(tSeq);

  // Batch UNNEST
  await client.query(`DELETE FROM messages WHERE chat_id = $1`, [chatId]);
  const tBatch = performance.now();
  await client.query(
    `INSERT INTO messages (chat_id, role, content, display, previews)
     SELECT $1, r, c, d, p::jsonb
     FROM UNNEST($2::text[], $3::text[], $4::text[], $5::text[])
       AS t(r, c, d, p)`,
    [chatId, roles, contents, displays, previews]
  );
  const batchMs = ms(tBatch);

  const { rows } = await client.query(
    `SELECT COUNT(*)::int AS n FROM messages WHERE chat_id = $1`,
    [chatId]
  );

  await client.query(`DELETE FROM chats WHERE id = $1`, [chatId]);
  await client.query(`DELETE FROM users WHERE id = $1`, [userId]);
  await client.query("COMMIT");

  const speedup = sequentialMs > 0 ? Number((sequentialMs / batchMs).toFixed(2)) : null;
  const report = {
    ok: rows[0].n === N,
    messages: N,
    sequentialMs,
    batchMs,
    speedup,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
  // Allow tiny timing noise on very fast local disks
  if (batchMs > sequentialMs * 1.05) process.exit(1);
} catch (err) {
  try {
    await client.query("ROLLBACK");
  } catch {
    /* ignore */
  }
  console.error(String(err?.message || err));
  process.exit(1);
} finally {
  client.release();
  await pool.end();
}
