// v3.0.0 - self-healing agent.
//
// Fixes three defects from v2.1.0:
//   1. `cmd /k` wrapper leaked one orphan terminal window per start.
//      Electron is now spawned directly, so there is no cmd window at all.
//   2. Stop killed the Electron PID but not the cmd parent, so orphans
//      survived every stop. A sweep now clears anything matching our tag.
//   3. Nothing restarted a dead or wedged scraper. A supervisor loop now
//      does both, driven by desired state persisted to disk.
//
// Behaviour added:
//   - Desired state ('running' / 'stopped') persists to .agent-state.json,
//     so an agent restart or a reboot restores the scraper automatically.
//     No dashboard click needed after a reboot.
//   - Crash recovery: if the scraper process dies while desired=running,
//     the supervisor relaunches it within SUPERVISE_INTERVAL_MS.
//   - Stuck watchdog: modules/heartbeat.js touches .scraper-heartbeat on
//     every heartbeat (whether or not the brain POST succeeds). If that
//     file goes stale past STUCK_AFTER_MS while the process is still
//     alive, the scraper is wedged, so we kill and relaunch it. This works
//     even when the brain is unreachable.
//   - Circuit breaker: at most MAX_RESTARTS_PER_HOUR automatic restarts,
//     so a persistent failure does not become a restart loop.
//
// Unchanged on purpose: the HTTP endpoints (/status, /start-bot, /stop-bot),
// the socket command contract, agent keep-alive, and registration.

const express = require('express');
const cors = require('cors');
const { spawn, exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const dotenv = require('dotenv');
const axios = require('axios');
const https = require('https');
const { io: ioClient } = require('socket.io-client');
const { log } = require('./modules/utils');

const app = express();
app.use(cors());
app.use(express.json());

dotenv.config({ path: path.join(__dirname, '.env') });

const BOT_TAG      = 'ec2-t2micro-scraper-bot';
const BOT_ID       = process.env.BOT_ID || 'unknown-bot';
const WINDOW_TITLE = 'UPWORK_SCRAPER_BOT_WINDOW';
const STATE_FILE   = path.join(__dirname, '.agent-state.json');
const HB_FILE      = path.join(__dirname, '.scraper-heartbeat');

// Tunables (override in .env if needed)
const SUPERVISE_INTERVAL_MS = Number(process.env.SUPERVISE_INTERVAL_MS || 30 * 1000);
const STUCK_AFTER_MS        = Number(process.env.STUCK_AFTER_MS        || 20 * 60 * 1000);
const START_GRACE_MS        = Number(process.env.START_GRACE_MS        || 3 * 60 * 1000);
const MAX_RESTARTS_PER_HOUR = Number(process.env.MAX_RESTARTS_PER_HOUR || 6);
// When the breaker is open, still retry this often rather than never.
const BREAKER_RETRY_MS      = Number(process.env.BREAKER_RETRY_MS      || 10 * 60 * 1000);

let botWindowPid  = null;
let lastStartedAt = 0;
let restartStamps = [];
let superviseBusy = false;
let superviseTicks  = 0;
let lastBreakerRetryAt = 0;

const socketRef = { current: null };

const PORT = 4001;
app.listen(PORT, async () => {
  log(`Bot agent v3.0.0 listening at http://localhost:${PORT}`);
  registerWithDashboard();
  socketRef.current = startBrainSocket();
  startCommandPolling(socketRef);
  startAgentKeepAlive();
  await adoptExistingScraper();
  startSupervisor();
});

// -- Desired-state persistence -----------------------------------------------

function readDesired() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).desired || 'stopped';
  } catch {
    return 'stopped';
  }
}

function writeDesired(desired) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ desired, at: new Date().toISOString() }, null, 2));
    log(`[State] desired=${desired}`);
  } catch (err) {
    log('[State] write failed:', err.message);
  }
}

// -- Process helpers ---------------------------------------------------------

// Returns true (alive), false (definitively gone), or null (UNKNOWN).
// Null matters: under load `tasklist` can time out, and treating that as
// "dead" makes the supervisor kill a perfectly healthy scraper. Observed in
// production as `scraper=DOWN | last progress 14s ago`, which is impossible.
function isPidAlive(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve(false);

    // Cheap path: signal 0 does not actually signal, it just asks the kernel
    // whether the pid exists. One syscall, no child process.
    //
    // This used to shell out to `tasklist` on every check. On a CPU-starved
    // box that call was itself timing out at 15s, which is what filled the
    // log with "PID check inconclusive" and left the supervisor blind.
    try {
      process.kill(pid, 0);
      return resolve(true);
    } catch (err) {
      if (err.code === 'EPERM') return resolve(true);   // exists, not ours
      if (err.code === 'ESRCH') return resolve(false);  // definitively gone
      // Anything else is genuinely unclear, fall through to tasklist.
    }

    exec(`tasklist /FI "PID eq ${pid}" /NH`, { timeout: 15000 }, (err, stdout) => {
      if (err) return resolve(null);                 // unknown, NOT dead
      const out = String(stdout || '');
      if (out.includes(String(pid))) return resolve(true);
      if (/No tasks|INFO:/i.test(out)) return resolve(false);
      resolve(null);
    });
  });
}

// Declares the scraper down only when BOTH the tracked PID is definitively
// gone AND no tagged main Electron exists. A restart is destructive, so we
// require positive evidence of death, never mere uncertainty.
async function isScraperRunning() {
  if (botWindowPid) {
    const alive = await isPidAlive(botWindowPid);
    if (alive === true) return true;
    if (alive === null) {
      log('[Supervisor] PID check inconclusive, assuming alive (will not restart)');
      return true;                                   // fail safe
    }
  }

  // PID looks gone. Before acting, check whether a tagged Electron is still
  // running under a different PID (helper exited, main re-exec'd, etc).
  const mains = await findExistingScraperPid();

  // More than one main process means zombies from a previous crash loop.
  // Adopting one of those makes the supervisor believe a corpse is healthy,
  // which is exactly how the bot sat dead for 66h while reporting "ok".
  if (mains.length > 1) {
    log(`[Supervisor] ${mains.length} tagged Electron processes found (zombies). Treating as DOWN so they get swept.`);
    botWindowPid = null;
    return false;
  }

  if (mains.length === 1) {
    // Only adopt a process that is actually making progress. A tagged
    // process whose last progress is ancient is a corpse, not a scraper.
    const age = heartbeatAgeMs();
    if (age > STUCK_AFTER_MS) {
      log(`[Supervisor] Found pid=${mains[0]} but last progress was ${Math.round(age / 1000)}s ago. Not adopting a stalled process.`);
      botWindowPid = null;
      return false;
    }
    if (mains[0] !== botWindowPid) {
      log(`[Supervisor] Re-adopting live scraper pid=${mains[0]}`);
    }
    botWindowPid = mains[0];
    return true;
  }

  botWindowPid = null;
  return false;
}

// Resolve the real electron.exe. Requiring 'electron' from plain Node returns
// the path to the binary, which is exactly what we want. Falls back to the
// known location inside node_modules.
function electronExe() {
  try {
    const p = require('electron');
    if (typeof p === 'string' && fs.existsSync(p)) return p;
  } catch { /* fall through */ }
  const fallback = path.join(__dirname, 'node_modules', 'electron', 'dist', 'electron.exe');
  return fs.existsSync(fallback) ? fallback : null;
}

function run(cmd) {
  return new Promise((resolve) => exec(cmd, { timeout: 20000 }, () => resolve()));
}

// Kill anything left over from previous runs: our tagged Electron processes
// plus any stray titled cmd window from the old v2 launcher.
async function sweepOrphans() {
  await run(`taskkill /F /T /FI "WINDOWTITLE eq ${WINDOW_TITLE}"`);
  await run(`wmic process where "CommandLine like '%--bot-tag=${BOT_TAG}%'" call terminate`);
}

// Return ALL main tagged Electron PIDs (helpers excluded). Normally zero or
// one; more than one means zombies survived a previous crash loop.
//
// Electron is multi-process: the main process plus renderer, GPU and utility
// helpers ALL inherit `--bot-tag` in their command line. Grabbing the first
// PID wmic returns can therefore adopt a short-lived helper, and when that
// helper exits the supervisor wrongly concludes the scraper died and
// restarts it. Helpers are distinguished by carrying `--type=` (for example
// `--type=renderer`), so the main process is the one WITHOUT it.
function findExistingScraperPid() {
  return new Promise((resolve) => {
    exec(
      `wmic process where "CommandLine like '%--bot-tag=${BOT_TAG}%'" get ProcessId,CommandLine /format:list`,
      { timeout: 20000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null);

        // /format:list emits repeated "CommandLine=...\nProcessId=...\n" blocks
        const text = String(stdout || '').replace(/\r/g, '');
        const blocks = text.split(/\n\s*\n/);
        const candidates = [];

        for (const block of blocks) {
          const cmdMatch = block.match(/CommandLine=(.*)/);
          const pidMatch = block.match(/ProcessId=(\d+)/);
          if (!pidMatch) continue;
          const pid = parseInt(pidMatch[1], 10);
          const cmd = cmdMatch ? cmdMatch[1] : '';
          if (!cmd.includes(`--bot-tag=${BOT_TAG}`)) continue;
          candidates.push({ pid, isHelper: /--type=/.test(cmd) });
        }

        const mains = candidates.filter((c) => !c.isHelper).map((c) => c.pid);
        // Return every main PID. More than one means leftovers from a previous
        // crash loop, which the caller treats as a corrupt state.
        resolve(mains);
      }
    );
  });
}

// On agent boot, reattach to a scraper that is already running rather than
// spawning a duplicate.
async function adoptExistingScraper() {
  const mains = await findExistingScraperPid();
  const age = heartbeatAgeMs();

  if (mains.length > 1) {
    log(`[Adopt] ${mains.length} tagged Electron processes found (zombies from a previous crash loop). Sweeping.`);
    await sweepOrphans();
    botWindowPid = null;
  } else if (mains.length === 1 && age > STUCK_AFTER_MS) {
    log(`[Adopt] Found pid=${mains[0]} but last progress was ${Math.round(age / 1000)}s ago. Stalled, sweeping instead of adopting.`);
    await sweepOrphans();
    botWindowPid = null;
  } else if (mains.length === 1) {
    botWindowPid = mains[0];
    // Deliberately NOT setting lastStartedAt: the start grace exists to let a
    // freshly spawned Electron boot. An adopted process is already running, so
    // granting it grace would only delay the stuck watchdog.
    log(`[Adopt] Reattached to existing scraper pid=${mains[0]} (last progress ${age === Infinity ? 'never' : Math.round(age / 1000) + 's'} ago)`);
  }

  log(`[Boot] desired=${readDesired()} scraperPid=${botWindowPid || 'none'}`);
}

// -- Heartbeat freshness -----------------------------------------------------

function touchHeartbeat() {
  try { fs.writeFileSync(HB_FILE, String(Date.now())); } catch { /* ignore */ }
}

function heartbeatAgeMs() {
  try { return Date.now() - fs.statSync(HB_FILE).mtimeMs; } catch { return Infinity; }
}

// -- Start / stop ------------------------------------------------------------

async function startScraper(reason = 'manual') {
  if (await isScraperRunning()) {
    log('[Start] Already running, ignoring');
    return { ok: true, already: true, pid: botWindowPid };
  }

  await sweepOrphans();

  const exe = electronExe();
  if (!exe) {
    log('[Start] electron.exe not found. Run `npm install` in the scraper folder.');
    return { ok: false, error: 'electron-not-found' };
  }

  // Reset freshness so the watchdog grace window starts clean.
  touchHeartbeat();

  const child = spawn(exe, ['.', `--bot-tag=${BOT_TAG}`], {
    cwd: __dirname,
    detached: true,
    stdio: 'ignore',
    windowsHide: false, // the window must be on the interactive desktop for AHK
  });
  child.unref();

  botWindowPid  = child.pid;
  lastStartedAt = Date.now();
  log(`[Start] Electron spawned pid=${botWindowPid} reason=${reason}`);
  return { ok: true, pid: botWindowPid };
}

async function stopScraper(socket, reason = 'manual') {
  const pid = botWindowPid;
  log(`[Stop] Stopping scraper pid=${pid || 'unknown'} reason=${reason}`);

  if (pid) await run(`taskkill /PID ${pid} /T /F`);
  await sweepOrphans();
  botWindowPid = null;

  if (socket) {
    socket.emit('agent:command_result', { botId: BOT_ID, command: 'stop', success: true });
  }
  return { ok: true };
}

// -- Supervisor --------------------------------------------------------------

// The breaker limits thrash, but it must never mean "give up forever": that
// leaves the bot dead until someone opens VNC, which is the whole thing we
// are trying to eliminate. Once the budget is spent we fall back to a slow
// retry (BREAKER_RETRY_MS) instead of holding indefinitely.
function canRestart() {
  const hourAgo = Date.now() - 3600 * 1000;
  restartStamps = restartStamps.filter((t) => t > hourAgo);
  if (restartStamps.length < MAX_RESTARTS_PER_HOUR) return true;

  const since = Date.now() - (lastBreakerRetryAt || 0);
  if (since >= BREAKER_RETRY_MS) {
    lastBreakerRetryAt = Date.now();
    log(`[Supervisor] Breaker open, but attempting a slow retry (every ${Math.round(BREAKER_RETRY_MS / 60000)}m)`);
    return true;
  }
  return false;
}

function noteRestart() { restartStamps.push(Date.now()); }

async function superviseTick() {
  if (superviseBusy) return;
  superviseBusy = true;
  try {
    if (readDesired() !== 'running') return;

    const running = await isScraperRunning();

    // Periodic health line (roughly every 5 min) so the agent console shows
    // at a glance that the loop is alive and making progress.
    if (superviseTicks++ % 10 === 0) {
      const ageMs = heartbeatAgeMs();
      const ageTxt = ageMs === Infinity ? 'never' : `${Math.round(ageMs / 1000)}s ago`;
      log(`[Supervisor] ${running ? 'ok' : 'SCRAPER DOWN'} | scraper=${running ? `pid ${botWindowPid}` : 'DOWN'} | last progress ${ageTxt} | restarts/h ${restartStamps.filter((t) => t > Date.now() - 3600000).length}/${MAX_RESTARTS_PER_HOUR}`);
    }

    // Case 1: process is gone but it should be running.
    if (!running) {
      if (!canRestart()) {
        log(`[Supervisor] Circuit breaker open (${restartStamps.length} restarts this hour). Holding.`);
        return;
      }
      log('[Supervisor] Scraper not running while desired=running. Starting.');
      noteRestart();
      await startScraper('crash-recovery');
      return;
    }

    // Case 2: process is alive but the loop has stopped making progress.
    if (Date.now() - lastStartedAt < START_GRACE_MS) return; // still booting
    const age = heartbeatAgeMs();
    if (age > STUCK_AFTER_MS) {
      if (!canRestart()) {
        log(`[Supervisor] Wedged but circuit breaker open (${restartStamps.length} restarts this hour). Holding.`);
        return;
      }
      log(`[Supervisor] Heartbeat stale ${Math.round(age / 1000)}s. Scraper wedged, restarting.`);
      noteRestart();
      await stopScraper(socketRef.current, 'stuck-watchdog');
      await new Promise((r) => setTimeout(r, 3000));
      await startScraper('stuck-watchdog');
    }
  } catch (err) {
    log('[Supervisor] Tick error:', err.message);
  } finally {
    superviseBusy = false;
  }
}

function startSupervisor() {
  log(`[Supervisor] Active. interval=${SUPERVISE_INTERVAL_MS}ms stuckAfter=${STUCK_AFTER_MS}ms maxRestarts/h=${MAX_RESTARTS_PER_HOUR}`);
  setInterval(superviseTick, SUPERVISE_INTERVAL_MS);
  setTimeout(superviseTick, 5000); // first check shortly after boot
}

// -- HTTP endpoints (contract unchanged) -------------------------------------

app.get('/status', async (req, res) => {
  try {
    const running = await isScraperRunning();
    return res.status(200).json({
      success: true,
      message: 'Bot status fetched',
      data: { status: running ? 'running' : 'stopped', pid: botWindowPid || null },
    });
  } catch (err) {
    console.error('[Agent /status Error]', err.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch bot status', data: null });
  }
});

app.post('/start-bot', async (req, res) => {
  try {
    writeDesired('running');
    const r = await startScraper('dashboard');
    return res.json({ success: r.ok, message: r.ok ? 'Bot start initiated' : 'Bot start failed', data: r });
  } catch (error) {
    console.error('[BOT START ERROR]', error.message);
    return res.status(500).json({ success: false, message: 'Bot start failed', error: error.message });
  }
});

app.post('/stop-bot', async (req, res) => {
  writeDesired('stopped');
  await stopScraper(socketRef.current, 'dashboard');
  return res.status(200).json({ success: true, message: 'Stop command executed', data: null });
});

// Diagnostics: shows everything the supervisor is reasoning about.
app.get('/health', async (req, res) => {
  const running = await isScraperRunning();
  const age = heartbeatAgeMs();
  return res.status(200).json({
    success: true,
    data: {
      agentVersion: '3.0.0',
      desired: readDesired(),
      scraperRunning: running,
      scraperPid: botWindowPid || null,
      heartbeatAgeSeconds: age === Infinity ? null : Math.round(age / 1000),
      stuckAfterSeconds: Math.round(STUCK_AFTER_MS / 1000),
      secondsSinceStart: lastStartedAt ? Math.round((Date.now() - lastStartedAt) / 1000) : null,
      autoRestartsLastHour: restartStamps.filter((t) => t > Date.now() - 3600000).length,
      maxRestartsPerHour: MAX_RESTARTS_PER_HOUR,
      socketConnected: !!socketRef.current?.connected,
      host: {
        freeMemMB:  Math.round(os.freemem() / 1048576),
        totalMemMB: Math.round(os.totalmem() / 1048576),
        // 1-minute load average per core. On Windows os.loadavg() returns
        // zeroes, so treat a 0 here as "not reported" rather than idle.
        loadAvg1:   Number(os.loadavg()[0].toFixed(2)),
        cpus:       os.cpus().length,
        uptimeHrs:  Math.round(os.uptime() / 360) / 10,
      },
    },
  });
});

// -- Socket.IO connection to brain -------------------------------------------

function startBrainSocket() {
  const BRAIN_URL = process.env.BRAIN_BASE_URL;
  if (!BRAIN_URL) { log('[Socket] BRAIN_BASE_URL not set, skipping socket'); return null; }

  const socketOrigin = BRAIN_URL.replace(/\/up-bot-brain-api\/?$/, '');

  const socket = ioClient(socketOrigin, {
    path: '/up-bot-brain-api/socket.io',
    reconnection: true,
    reconnectionDelay: 3000,
    reconnectionDelayMax: 15000,
    reconnectionAttempts: Infinity,
    transports: ['websocket', 'polling'],
  });

  socket.on('connect', () => {
    log(`[Socket] Connected to brain (id=${socket.id})`);
    socket.emit('agent:register', { botId: BOT_ID });
  });

  socket.on('bot:command', async ({ command }) => {
    log(`[Socket] Received command: ${command}`);
    if (command === 'start') {
      writeDesired('running');
      await startScraper('socket');
    } else if (command === 'stop') {
      writeDesired('stopped');
      await stopScraper(socket, 'socket');
    }
  });

  socket.on('disconnect', (reason) => log(`[Socket] Disconnected: ${reason}`));
  socket.on('connect_error', (err) => log(`[Socket] Connection error: ${err.message}`));

  return socket;
}

// -- HTTP polling fallback ----------------------------------------------------

function startCommandPolling(socketRef) {
  const POLL_INTERVAL = 5000;
  const botId = process.env.BOT_ID;

  setInterval(async () => {
    if (socketRef.current?.connected) return;
    try {
      const res = await axios.get(
        `${process.env.BRAIN_BASE_URL}/bots/poll-command/${botId}`,
        { timeout: 4000 }
      );
      const command = res.data?.data?.command;
      if (command === 'start') {
        log('[Agent:Poll] Received start command');
        writeDesired('running');
        await startScraper('poll');
      } else if (command === 'stop') {
        log('[Agent:Poll] Received stop command');
        writeDesired('stopped');
        await stopScraper(null, 'poll');
      }
    } catch (err) {
      if (!['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET'].includes(err.code)) {
        log('[Agent:Poll] Error:', err.message);
      }
    }
  }, POLL_INTERVAL);
}

// -- Agent keep-alive ---------------------------------------------------------

function startAgentKeepAlive() {
  const botId = process.env.BOT_ID;
  const brainUrl = process.env.BRAIN_BASE_URL;
  if (!botId || !brainUrl) return;

  const ping = async () => {
    try {
      await axios.post(`${brainUrl}/bots/agent-heartbeat`, { botId }, { timeout: 15000 });
    } catch (err) {
      if (!['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET'].includes(err.code)) {
        log('[Agent:KeepAlive] Error:', err.message);
      }
    }
  };

  ping();
  setInterval(ping, 30000);
}

// -- Registration -------------------------------------------------------------

async function registerWithDashboard() {
  const ip = await getPublicIP();
  try {
    const res = await axios.post(`${process.env.BRAIN_BASE_URL}/bots/register`, {
      botId: process.env.BOT_ID,
      ip,
      port: PORT,
    });
    log('[Bot Registered]', res.data);
  } catch (err) {
    console.error('[Registration Failed]', err.message);
  }
}

function getPublicIP() {
  return new Promise((resolve) => {
    https.get('https://api.ipify.org', (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve(data.trim()));
    }).on('error', (err) => {
      console.error('[IP Fetch Error]', err.message);
      resolve('127.0.0.1');
    });
  });
}

// Keep the process alive through unexpected errors. Task Scheduler and the
// wrapper .bat both restart the agent, but staying up is better than churning.
process.on('uncaughtException',  (err) => log('[Agent] uncaughtException:', err.message));
process.on('unhandledRejection', (err) => log('[Agent] unhandledRejection:', err?.message || err));
