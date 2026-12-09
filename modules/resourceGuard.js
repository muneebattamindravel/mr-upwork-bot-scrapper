// Resource guard for a t2.micro-class box (1 vCPU / 1 GB, burstable).
//
// Three jobs:
//   1. Decide when the Electron process should recycle itself. Chromium leaks
//      steadily; the only reliable way to reclaim it is a fresh process. The
//      agent supervisor restarts us, so exiting IS the recycle.
//   2. Measure real CPU duty per cycle and compute how long to idle so the
//      average stays under a target. A burstable instance earns credits only
//      while idle; running flat out drains them and the box gets throttled to
//      ~10% of a core, which is what made `tasklist` take 15s.
//   3. Report pressure so the dashboard and logs can show it.

const os = require('os');
const { log } = require('./utils');

// ── Tunables (env-overridable; bot settings can override at call sites) ──────
const RECYCLE_AFTER_CYCLES  = Number(process.env.RECYCLE_AFTER_CYCLES  || 10);
const RECYCLE_AFTER_MINUTES = Number(process.env.RECYCLE_AFTER_MINUTES || 90);
const RECYCLE_FREE_MEM_MB   = Number(process.env.RECYCLE_FREE_MEM_MB   || 150);
const RECYCLE_RSS_MB        = Number(process.env.RECYCLE_RSS_MB        || 600);

// Target average CPU duty across cycle+idle. t2.micro baseline is 10% of one
// core; 35% still spends credits but slowly, and keeps throughput usable.
// Lower it toward 15 if the box is still being throttled.
const CPU_TARGET_PERCENT    = Number(process.env.CPU_TARGET_PERCENT    || 35);
const MAX_ADAPTIVE_IDLE_MS  = Number(process.env.MAX_ADAPTIVE_IDLE_MS  || 10 * 60 * 1000);

const processStartedAt = Date.now();

// ── CPU sampling ─────────────────────────────────────────────────────────────
// os.cpus() exposes cumulative tick counters per core. Diffing two snapshots
// gives real utilisation over the interval, including other processes, which
// is what actually drains burst credits.
function cpuSnapshot() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    for (const k of Object.keys(c.times)) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

function cpuBusyFraction(a, b) {
  const dIdle  = b.idle  - a.idle;
  const dTotal = b.total - a.total;
  if (dTotal <= 0) return 0;
  const busy = 1 - dIdle / dTotal;
  return Math.max(0, Math.min(1, busy));
}

// ── Memory ───────────────────────────────────────────────────────────────────
function memorySnapshot() {
  const freeMB  = Math.round(os.freemem()  / 1048576);
  const totalMB = Math.round(os.totalmem() / 1048576);
  let rssMB = 0;
  try { rssMB = Math.round(process.memoryUsage().rss / 1048576); } catch { /* ignore */ }
  return { freeMB, totalMB, rssMB, usedPct: Math.round((1 - freeMB / totalMB) * 100) };
}

/**
 * Should this Electron process exit so the agent starts a clean one?
 * Returns a reason string, or null to keep running.
 */
function shouldRecycle(cycleCount, overrides = {}) {
  const afterCycles  = overrides.recycleAfterCycles  ?? RECYCLE_AFTER_CYCLES;
  const afterMinutes = overrides.recycleAfterMinutes ?? RECYCLE_AFTER_MINUTES;
  const freeMemFloor = overrides.recycleFreeMemMb    ?? RECYCLE_FREE_MEM_MB;
  const rssCeiling   = overrides.recycleRssMb        ?? RECYCLE_RSS_MB;

  const mem = memorySnapshot();
  const ageMin = (Date.now() - processStartedAt) / 60000;

  if (mem.freeMB > 0 && mem.freeMB < freeMemFloor) {
    return `free memory ${mem.freeMB}MB below ${freeMemFloor}MB floor`;
  }
  if (mem.rssMB > rssCeiling) {
    return `main-process RSS ${mem.rssMB}MB above ${rssCeiling}MB ceiling`;
  }
  if (afterCycles > 0 && cycleCount > 0 && cycleCount % afterCycles === 0) {
    return `${cycleCount} cycles completed (recycle every ${afterCycles})`;
  }
  if (afterMinutes > 0 && ageMin >= afterMinutes) {
    return `process age ${Math.round(ageMin)}min reached ${afterMinutes}min limit`;
  }
  return null;
}

/**
 * How long to idle after a cycle so average CPU duty stays near the target.
 *
 *   duty = (busy * cycleMs) / (cycleMs + idleMs)
 *   idleMs = cycleMs * (busy / target - 1)
 *
 * Returns 0 when the cycle was already light enough.
 */
function adaptiveIdleMs(cycleMs, busyFraction, overrides = {}) {
  const targetPct = overrides.cpuTargetPercent ?? CPU_TARGET_PERCENT;
  const maxIdle   = overrides.maxAdaptiveIdleMs ?? MAX_ADAPTIVE_IDLE_MS;
  const target = Math.max(0.05, Math.min(0.95, targetPct / 100));

  if (!cycleMs || cycleMs <= 0) return 0;
  if (busyFraction <= target) return 0;

  const needed = cycleMs * (busyFraction / target - 1);
  return Math.round(Math.max(0, Math.min(maxIdle, needed)));
}

function describe(mem, busyFraction) {
  const pct = Math.round(busyFraction * 100);
  return `mem ${mem.freeMB}/${mem.totalMB}MB free (${mem.usedPct}% used, rss ${mem.rssMB}MB) · cpu ${pct}% during cycle`;
}

/**
 * Exit so the agent supervisor starts a clean Electron. process.exit is the
 * hammer after a short grace, because app.quit() can itself hang when a
 * renderer is wedged.
 */
function recycleNow(reason, sendHeartbeat) {
  log(`[ResourceGuard] RECYCLING: ${reason}`);
  const finish = () => {
    try { require('electron').app.quit(); } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 2000);
  };
  if (typeof sendHeartbeat === 'function') {
    sendHeartbeat({
      status: 'idle',
      message: `Recycling scraper: ${reason}`,
    }).catch(() => {}).then(() => setTimeout(finish, 800));
  } else {
    setTimeout(finish, 800);
  }
}

module.exports = {
  cpuSnapshot,
  cpuBusyFraction,
  memorySnapshot,
  shouldRecycle,
  adaptiveIdleMs,
  describe,
  recycleNow,
};
