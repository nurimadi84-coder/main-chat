/**
 * Live HTTP capacity proof: sustain 10–30 RPS against light endpoints
 * and measure p50/p95 latency. Does not burn model tokens.
 *
 * Usage:
 *   node scripts/load-proof.mjs
 *   BASE=http://127.0.0.1:3000 RPS=30 DURATION_SEC=8 node scripts/load-proof.mjs
 */
import assert from "node:assert/strict";

const BASE = String(process.env.BASE || "http://127.0.0.1:3000").replace(
  /\/$/,
  ""
);
const RPS = Math.max(1, Number(process.env.RPS || 30) || 30);
const DURATION_SEC = Math.max(1, Number(process.env.DURATION_SEC || 8) || 8);
const PATH = process.env.PATH_NAME || "/api/health";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx];
}

async function oneRequest() {
  const t0 = performance.now();
  let status = 0;
  let ok = false;
  try {
    const res = await fetch(`${BASE}${PATH}`, {
      headers: { accept: "application/json" },
    });
    status = res.status;
    ok = res.ok;
    await res.arrayBuffer();
  } catch (err) {
    return {
      ok: false,
      status: 0,
      ms: performance.now() - t0,
      error: String(err?.message || err).slice(0, 120),
    };
  }
  return { ok, status, ms: performance.now() - t0 };
}

async function runWave(targetRps, durationSec) {
  const intervalMs = 1000 / targetRps;
  const end = performance.now() + durationSec * 1000;
  const inflight = new Set();
  const results = [];
  let launched = 0;

  while (performance.now() < end) {
    const start = performance.now();
    launched += 1;
    const p = oneRequest().then((r) => {
      results.push(r);
      inflight.delete(p);
    });
    inflight.add(p);
    const elapsed = performance.now() - start;
    const wait = intervalMs - elapsed;
    if (wait > 0) await sleep(wait);
  }
  await Promise.all([...inflight]);
  return { launched, results };
}

function summarize(label, { launched, results }) {
  const ok = results.filter((r) => r.ok);
  const fail = results.filter((r) => !r.ok);
  const times = ok.map((r) => r.ms).sort((a, b) => a - b);
  const wallHint = results.length / Math.max(1, DURATION_SEC);
  const summary = {
    label,
    launched,
    completed: results.length,
    ok: ok.length,
    fail: fail.length,
    successRate: results.length
      ? Number(((ok.length / results.length) * 100).toFixed(2))
      : 0,
    approxRps: Number(wallHint.toFixed(2)),
    latencyMs: {
      p50: Number(percentile(times, 50).toFixed(2)),
      p95: Number(percentile(times, 95).toFixed(2)),
      p99: Number(percentile(times, 99).toFixed(2)),
      max: Number((times[times.length - 1] || 0).toFixed(2)),
    },
    sampleErrors: fail.slice(0, 3).map((f) => ({
      status: f.status,
      error: f.error || null,
    })),
  };
  return summary;
}

console.log(
  `load-proof BASE=${BASE} PATH=${PATH} RPS=${RPS} DURATION_SEC=${DURATION_SEC}`
);

// Warmup
await oneRequest();

const wave10 = summarize("rps10", await runWave(10, Math.min(4, DURATION_SEC)));
const wave30 = summarize("rps30", await runWave(RPS, DURATION_SEC));

// Bootstrap is heavier (db + registration check) — prove 15 RPS
const prevPath = PATH;
process.env.PATH_NAME = "/api/bootstrap";
const boot = await (async () => {
  const PATH_BOOT = "/api/bootstrap";
  const intervalMs = 1000 / 15;
  const end = performance.now() + 5 * 1000;
  const results = [];
  const inflight = new Set();
  while (performance.now() < end) {
    const start = performance.now();
    const p = fetch(`${BASE}${PATH_BOOT}`)
      .then(async (res) => {
        await res.arrayBuffer();
        results.push({ ok: res.ok, status: res.status, ms: 0 });
      })
      .catch((err) => {
        results.push({ ok: false, status: 0, error: String(err.message) });
      })
      .finally(() => inflight.delete(p));
    inflight.add(p);
    const wait = intervalMs - (performance.now() - start);
    if (wait > 0) await sleep(wait);
  }
  await Promise.all([...inflight]);
  return summarize("bootstrap_rps15", {
    launched: results.length,
    results,
  });
})();
void prevPath;

const report = {
  ok: true,
  waves: [wave10, wave30, boot],
  criteria: {
    health_rps30_success_gte: 99,
    health_rps30_p95_ms_lt: 500,
    bootstrap_rps15_success_gte: 99,
  },
};

try {
  assert.ok(wave30.successRate >= 99, `health@${RPS}: success ${wave30.successRate}%`);
  assert.ok(
    wave30.latencyMs.p95 < 500,
    `health@${RPS}: p95 ${wave30.latencyMs.p95}ms`
  );
  assert.ok(wave10.successRate >= 99, `health@10: success ${wave10.successRate}%`);
  assert.ok(
    boot.successRate >= 99,
    `bootstrap@15: success ${boot.successRate}%`
  );
} catch (err) {
  report.ok = false;
  report.failReason = err.message;
}

console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
