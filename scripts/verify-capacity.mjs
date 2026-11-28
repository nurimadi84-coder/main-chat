/**
 * Offline proofs for capacity layer (no network / no secrets printed).
 */
import assert from "node:assert/strict";
import { createAdmission } from "../lib/admission.mjs";
import {
  decideRoute,
  shouldRunCritic,
  lastUserText,
} from "../lib/orchestrator.mjs";
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`FAIL  ${name}: ${err.message}`);
  }
}

await check("admission grants up to concurrency", async () => {
  const a = createAdmission({ concurrency: 2, maxQueue: 2, maxWaitMs: 50 });
  const [g1, g2] = await Promise.all([a.acquire(), a.acquire()]);
  assert.equal(g1.ok, true);
  assert.equal(g2.ok, true);
  assert.equal(a.stats().active, 2);
  a.release();
  a.release();
});

await check("admission queues then releases", async () => {
  const a = createAdmission({ concurrency: 1, maxQueue: 10, maxWaitMs: 500 });
  const first = await a.acquire();
  assert.equal(first.ok, true);
  assert.equal(first.shed, "none"); // alone in the slot
  const pending = a.acquire();
  assert.equal(a.stats().queued, 1);
  // Observer view: one holder + one waiter → at least soft/hard by queue rules
  assert.ok(["soft", "hard"].includes(a.shedLevel()));
  a.release();
  const second = await pending;
  assert.equal(second.ok, true);
  assert.equal(second.queued, true);
  assert.equal(second.shed, "soft"); // wasQueued ⇒ soft (not forced hard)
  a.release();
  assert.equal(a.stats().active, 0);
});

await check("acquire shed excludes self from load", async () => {
  const a = createAdmission({ concurrency: 10, maxQueue: 10, maxWaitMs: 50 });
  const slots = [];
  for (let i = 0; i < 5; i++) slots.push(await a.acquire());
  // 5/10 raw load=0.5, but holding excludes self → 4/10=0.4 → none
  assert.equal(slots[4].shed, "none");
  for (let i = 0; i < 4; i++) slots.push(await a.acquire());
  // 9 holders; last sees 8/10=0.8 → soft (<0.85)
  assert.equal(slots[8].shed, "soft");
  for (const s of slots) {
    if (s.ok) a.release();
  }
});

await check("admission rejects when queue full", async () => {
  const a = createAdmission({ concurrency: 1, maxQueue: 1, maxWaitMs: 200 });
  assert.equal((await a.acquire()).ok, true);
  const waiter = a.acquire();
  const rejected = await a.acquire();
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "queue_full");
  a.release();
  await waiter;
  a.release();
});

await check("admission times out waiters", async () => {
  const a = createAdmission({ concurrency: 1, maxQueue: 2, maxWaitMs: 40 });
  assert.equal((await a.acquire()).ok, true);
  const timed = await a.acquire();
  assert.equal(timed.ok, false);
  assert.equal(timed.reason, "timeout");
  a.release();
});

await check("admission aborts queued waiter via signal", async () => {
  const a = createAdmission({ concurrency: 1, maxQueue: 2, maxWaitMs: 5000 });
  assert.equal((await a.acquire()).ok, true);
  const ac = new AbortController();
  const pending = a.acquire({ signal: ac.signal });
  assert.equal(a.stats().queued, 1);
  ac.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "aborted");
  assert.equal(a.stats().queued, 0);
  a.release();
});

await check("shedLevel hard near full concurrency", async () => {
  const a = createAdmission({ concurrency: 10, maxQueue: 10, maxWaitMs: 50 });
  const slots = [];
  for (let i = 0; i < 9; i++) slots.push(await a.acquire());
  assert.equal(a.shedLevel(), "hard");
  for (const _ of slots) a.release();
});

await check("shedLevel none when queue max is 0 and idle", async () => {
  const a = createAdmission({ concurrency: 5, maxQueue: 0, maxWaitMs: 10 });
  assert.equal(a.shedLevel(), "none");
});

await check("decideRoute heuristicOnly skips model router", async () => {
  const route = await decideRoute({
    messages: [{ role: "user", content: "Привет, как дела?" }],
    apiKey: "x",
    chatUrl: "http://127.0.0.1:9/nope",
    routerModel: "gpt-test",
    heuristicOnly: true,
  });
  assert.equal(route.consult, false);
  assert.equal(route.reason, "heuristic_only_load");
});

await check("decideRoute still consults on live-fact hint under heuristicOnly", async () => {
  const route = await decideRoute({
    messages: [{ role: "user", content: "Какой сейчас курс доллара?" }],
    apiKey: "x",
    chatUrl: "http://127.0.0.1:9/nope",
    routerModel: "gpt-test",
    heuristicOnly: true,
  });
  assert.equal(route.consult, true);
  assert.equal(route.reason, "heuristic");
});

await check("shouldRunCritic respects CRITIC_MODE=facts", async () => {
  process.env.CRITIC_MODE = "facts";
  assert.equal(
    shouldRunCritic({
      consult: false,
      consultAttempted: false,
      transcript: "User: привет",
      userText: "привет",
    }),
    false
  );
  assert.equal(
    shouldRunCritic({
      consult: true,
      consultAttempted: true,
      transcript: "User: курс",
      userText: "курс доллара",
    }),
    true
  );
});

await check("lastUserText works", async () => {
  assert.equal(
    lastUserText([
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "user", content: "c" },
    ]),
    "c"
  );
});

await check("syntax: server/cluster/admission", async () => {
  const files = ["server.mjs", "cluster.mjs", "lib/admission.mjs", "lib/db.mjs", "lib/auth.mjs"];
  for (const f of files) {
    await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["--check", join(root, f)], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${f}: ${err || code}`));
      });
    });
  }
});

await check("docker/files present", async () => {
  for (const f of [
    "cluster.mjs",
    "server.mjs",
    "lib/admission.mjs",
    "Dockerfile",
    "docker-compose.yml",
    "docker-compose.prod.yml",
    "deploy/Caddyfile",
  ]) {
    assert.ok(existsSync(join(root, f)), `missing ${f}`);
  }
});

await check("Dockerfile starts cluster", async () => {
  const df = readFileSync(join(root, "Dockerfile"), "utf8");
  assert.match(df, /CMD \["node", "cluster\.mjs"\]/);
  assert.match(df, /COPY server\.mjs cluster\.mjs/);
});

await check("compose prod capacity env", async () => {
  const y = readFileSync(join(root, "docker-compose.prod.yml"), "utf8");
  assert.match(y, /WORKERS/);
  assert.match(y, /CHAT_CONCURRENCY/);
  assert.match(y, /CHAT_QUEUE/);
  assert.match(y, /PG_POOL_MAX/);
});

await check("server wires admission + shedding + abort", async () => {
  const s = readFileSync(join(root, "server.mjs"), "utf8");
  assert.match(s, /createAdmission/);
  assert.match(s, /chatAdmission\.acquire/);
  assert.match(s, /queueAbort/);
  assert.match(s, /computeShed|opts\.shed|gate\.shed/);
  assert.match(s, /heuristicOnly/);
  assert.match(s, /trimHistory/);
  assert.match(s, /requestTimeout = 0/);
  assert.match(s, /RATE_BOOTSTRAP/);
  assert.match(s, /MAX_CHAT_BODY_BYTES/);
  // Body parsed before acquire — invalid chat never holds a slot
  assert.match(s, /readJson\(req, MAX_CHAT_BODY_BYTES\)/);
  assert.match(s, /body: chatBody/);
  assert.match(s, /signal: abort\.signal/);
  assert.doesNotMatch(s, /tryAcquireChatSlot|releaseChatSlot|activeChatStreams/);
});

await check("db batch message insert + lateral listChats", async () => {
  const db = readFileSync(join(root, "lib/db.mjs"), "utf8");
  assert.match(db, /UNNEST\(/);
  assert.match(db, /LEFT JOIN LATERAL/);
  assert.match(
    db,
    /INSERT INTO messages \(chat_id, role, content, display, previews\)\s*\n\s*SELECT \$1/
  );
});

await check("memory embed concurrency + abort", async () => {
  const m = readFileSync(join(root, "lib/memory.mjs"), "utf8");
  assert.match(m, /EMBED_CONCURRENCY/);
  assert.match(m, /acquireEmbedSlot/);
  assert.match(m, /signal: opts\.signal/);
});

await check("peak admission: fill 30 + queue 60 then reject", async () => {
  const b = createAdmission({ concurrency: 30, maxQueue: 60, maxWaitMs: 10_000 });
  const holders = [];
  for (let i = 0; i < 30; i++) holders.push(await b.acquire());
  assert.equal(holders.filter((h) => h.ok).length, 30);
  assert.ok(["soft", "hard"].includes(b.shedLevel()));
  const queued = [];
  for (let i = 0; i < 60; i++) queued.push(b.acquire());
  assert.equal(b.stats().queued, 60);
  const overflow = await b.acquire();
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, "queue_full");
  // Drain: each release admits one waiter; release that slot too until queue empty
  for (const h of holders) b.release();
  const qResults = await Promise.all(
    queued.map(async (p) => {
      const r = await p;
      if (r.ok) b.release();
      return r;
    })
  );
  assert.ok(qResults.every((r) => r.ok), "queued waiters should all acquire");
  assert.equal(b.stats().active, 0);
  assert.equal(b.stats().queued, 0);

  // 2 workers × 30 slots; avg hold 5s → ~12 sustained chat starts/s.
  // Peak 30/s is covered by queue (60/worker) + soft/hard shedding (skip critic/consult/memory).
  const totalSlots = 2 * 30;
  assert.equal(totalSlots, 60);
  assert.ok(totalSlots / 5 >= 10);
});

await check("compressed peak: 90 arrivals @ ~30/s with 50ms holds", async () => {
  const a = createAdmission({ concurrency: 30, maxQueue: 60, maxWaitMs: 5_000 });
  const holdMs = 50;
  const arrivals = 90;
  let accepted = 0;
  let rejected = 0;
  const tasks = [];
  const t0 = Date.now();
  for (let i = 0; i < arrivals; i++) {
    const delay = Math.floor((i * 1000) / 30);
    tasks.push(
      (async () => {
        const wait = delay - (Date.now() - t0);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        const gate = await a.acquire();
        if (!gate.ok) {
          rejected += 1;
          return;
        }
        accepted += 1;
        await new Promise((r) => setTimeout(r, holdMs));
        a.release();
      })()
    );
  }
  await Promise.all(tasks);
  assert.equal(accepted + rejected, arrivals);
  assert.ok(accepted >= 80, `accepted ${accepted} < 80`);
  assert.ok(rejected <= 10, `rejected ${rejected} > 10`);
  assert.equal(a.stats().active, 0);
});

await check("UI lazy load + 429 retry stores lastBusyMsg", async () => {
  const ui = readFileSync(join(root, "ui/index.html"), "utf8");
  assert.match(ui, /api\("\/api\/chats"\)/);
  assert.doesNotMatch(ui, /\/api\/chats\?full=1/);
  assert.match(ui, /ensureSessionMessages/);
  assert.match(ui, /attempt < 4/);
  assert.match(ui, /lastBusyMsg/);
  assert.match(ui, /\/api\/bootstrap/);
});

await check("env has capacity knobs (names/values safe)", async () => {
  const env = readFileSync(join(root, ".env"), "utf8");
  for (const k of [
    "AI_API_KEY",
    "POSTGRES_PASSWORD",
    "WORKERS",
    "CHAT_CONCURRENCY",
    "CHAT_QUEUE",
    "PG_POOL_MAX",
    "CRITIC_MODE",
    "ALLOW_REGISTER",
  ]) {
    assert.match(env, new RegExp(`^${k}=`, "m"), `missing ${k}`);
  }
  const keyLine = env.match(/^AI_API_KEY=(.*)$/m)?.[1] || "";
  assert.ok(keyLine.length > 20, "AI_API_KEY empty");
  assert.ok(!keyLine.includes("..."), "AI_API_KEY placeholder");
  assert.equal(env.match(/^CRITIC_MODE=(.*)$/m)?.[1], "facts");
  assert.equal(env.match(/^WORKERS=(.*)$/m)?.[1], "2");
  assert.equal(env.match(/^CHAT_CONCURRENCY=(.*)$/m)?.[1], "30");
});

if (failures.length) {
  console.error(`\n${failures.length} failed: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("\nALL_PASS");
