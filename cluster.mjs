/**
 * Multi-process entry for production throughput.
 * Each worker runs server.mjs (HTTP + chat admission is per-worker).
 *
 * WORKERS=2 (default) | auto | number
 */
import cluster from "node:cluster";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const serverPath = join(root, "server.mjs");

function workerCount() {
  const raw = String(process.env.WORKERS || "2").trim().toLowerCase();
  if (raw === "1" || raw === "off" || raw === "false") return 1;
  if (raw === "auto" || raw === "0") {
    return Math.min(4, Math.max(2, availableParallelism() || 2));
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return 2;
  return Math.min(8, Math.trunc(n));
}

const n = workerCount();

if (n === 1 || !cluster.isPrimary) {
  await import(serverPath);
} else {
  console.log(`[cluster] primary pid=${process.pid} workers=${n}`);
  for (let i = 0; i < n; i++) cluster.fork();

  cluster.on("exit", (worker, code, signal) => {
    console.warn(
      `[cluster] worker ${worker.process.pid} exited code=${code} signal=${signal || "-"} — restarting`
    );
    if (!shuttingDown) cluster.fork();
  });

  let shuttingDown = false;
  const stop = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[cluster] ${sig} — stopping workers`);
    for (const id of Object.keys(cluster.workers || {})) {
      cluster.workers[id]?.process.kill("SIGTERM");
    }
    setTimeout(() => process.exit(0), 10_000).unref?.();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}
