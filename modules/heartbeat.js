const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { log } = require('./utils');

const botId = process.env.BOT_ID || 'default-bot';

let currentStatus = 'booting';
let currentMessage = '';
let currentJobUrl = '';

// Local progress marker read by the agent's stuck watchdog (agent.js v3).
// Written to disk so it works even when the brain is unreachable.
const PROGRESS_FILE = path.join(__dirname, '..', '.scraper-heartbeat');

// Only these statuses prove the cycle moved FORWARD. The periodic ping from
// startHeartbeatInterval re-sends the sticky status with status='' and must
// never count, otherwise a deadlocked scraper would look healthy forever
// (the Node event loop keeps firing timers while a promise hangs).
// Mirrors the brain's lastCycleProgressAt logic in cronCheckOfflineBots.
const PROGRESS_STATUSES = new Set([
  'navigating_feed',
  'visiting_job_detail',
  'saving_to_db',
  'cycle_complete',
  'cloudflare_passed',
  'idle',
]);

function markProgress() {
  try {
    fs.writeFileSync(PROGRESS_FILE, String(Date.now()));
  } catch {
    // Never let a disk hiccup break the scrape loop.
  }
}

async function sendHeartbeat({ status = '', message = '', jobUrl = '', statsInc = null, statsSet = null, progress = null }) {
  // Mark progress BEFORE the network call, and only for an explicitly passed
  // forward-progress status. Done first so a brain outage cannot make a
  // healthy scraper look wedged to the local watchdog.
  if (status && PROGRESS_STATUSES.has(status)) markProgress();

  try {
    currentStatus = status || currentStatus;
    currentMessage = message || currentMessage;
    currentJobUrl = jobUrl || currentJobUrl;

    const cleanURL = currentJobUrl?.split('?')[0] || '';

    const payload = {
      botId,
      status: currentStatus,
      message: currentMessage,
      jobUrl: cleanURL,
      timestamp: new Date().toISOString()
    };
    if (statsInc)  payload.statsInc  = statsInc;
    if (statsSet)  payload.statsSet  = statsSet;
    if (progress)  payload.progress  = progress;

    await axios.post(`${process.env.BRAIN_BASE_URL}/bots/heartbeat`, payload);

    log(`[📡 Heartbeat] ${currentStatus} — ${currentMessage}`);
  } catch (err) {
    log('[⚠️ Heartbeat Failed]', err.message);
  }
}

function startHeartbeatInterval(interval = 10000) {
  setInterval(() => {
    sendHeartbeat({});
  }, interval);
}

module.exports = {
  sendHeartbeat,
  startHeartbeatInterval
};
