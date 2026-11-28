/**
 * Bounded concurrency + wait queue for expensive chat turns.
 */

export function createAdmission({
  concurrency = 30,
  maxQueue = 60,
  maxWaitMs = 15_000,
} = {}) {
  let active = 0;
  const waiters = [];

  function wake() {
    while (active < concurrency && waiters.length) {
      const next = waiters.shift();
      if (!next) break;
      if (next.timer) clearTimeout(next.timer);
      if (next.aborted) continue;
      if (next.signal) {
        try {
          next.signal.removeEventListener("abort", next.onAbort);
        } catch {
          /* ignore */
        }
      }
      active += 1;
      // Exclude this holder from load so a just-woken job is not always "hard"
      next.resolve({
        ok: true,
        queued: true,
        shed: computeShed({ holding: true, wasQueued: true }),
      });
    }
  }

  function stats() {
    return {
      active,
      queued: waiters.length,
      concurrency,
      maxQueue,
      maxWaitMs,
      load: concurrency > 0 ? active / concurrency : 1,
    };
  }

  /**
   * @param {{ holding?: boolean, wasQueued?: boolean }} [opts]
   * holding=true → current caller already counted in `active`
   */
  function computeShed(opts = {}) {
    const holding = opts.holding === true;
    const wasQueued = opts.wasQueued === true;
    const counted = holding ? Math.max(0, active - 1) : active;
    const load = concurrency > 0 ? counted / concurrency : 1;
    const queued = waiters.length;
    const queueHard =
      maxQueue > 0 && queued >= Math.max(1, Math.ceil(maxQueue * 0.5));

    let level = "none";
    if (load >= 0.85 || queueHard) level = "hard";
    else if (load >= 0.55 || queued > 0 || wasQueued) level = "soft";
    return level;
  }

  /** soft | hard | none — for observers; prefer gate.shed from acquire() */
  function shedLevel() {
    return computeShed({ holding: false });
  }

  /**
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<{ ok: true, queued: boolean, shed: string } | { ok: false, reason: string }>}
   */
  function acquire(opts = {}) {
    const signal = opts.signal;
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, reason: "aborted" });
    }

    if (active < concurrency) {
      active += 1;
      return Promise.resolve({
        ok: true,
        queued: false,
        shed: computeShed({ holding: true, wasQueued: false }),
      });
    }

    if (waiters.length >= maxQueue) {
      return Promise.resolve({ ok: false, reason: "queue_full" });
    }

    return new Promise((resolve) => {
      const entry = {
        aborted: false,
        timer: null,
        signal,
        onAbort: null,
        resolve: (value) => resolve(value),
      };

      entry.onAbort = () => {
        entry.aborted = true;
        if (entry.timer) clearTimeout(entry.timer);
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        resolve({ ok: false, reason: "aborted" });
      };

      if (signal) {
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      entry.timer = setTimeout(() => {
        entry.aborted = true;
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        if (signal && entry.onAbort) {
          signal.removeEventListener("abort", entry.onAbort);
        }
        resolve({ ok: false, reason: "timeout" });
      }, maxWaitMs);

      waiters.push(entry);
    });
  }

  function release() {
    active = Math.max(0, active - 1);
    wake();
  }

  return { acquire, release, stats, shedLevel, computeShed };
}
