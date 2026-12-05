const path = require('path');
const { wait } = require('./utils');
const { sendHeartbeat } = require('./heartbeat');
const { getBotSettings } = require('./botSettings');
const { exec } = require('child_process');
const { log } = require('./utils');

// Local timeout wrapper. main.js has its own execJS and the project rule is
// "never call executeJavaScript directly" because a wedged GPU process makes
// it hang forever. This module previously broke that rule.
function execJS(win, code, timeout = 4000) {
  return Promise.race([
    win.webContents.executeJavaScript(code),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`[execJS] Timeout after ${timeout}ms`)), timeout)
    ),
  ]);
}

// Hard ceiling on a single Cloudflare challenge. If the challenge is not
// cleared within this window (page never loaded, widget never rendered,
// clicks rejected), we stop trying and kill this Electron process. The agent
// supervisor sees it die and starts a clean one within ~30s, which gets a
// fresh session and a fresh challenge.
//
// Without this the solver gave up after 3 attempts and let the cycle continue
// against a broken page, which is how a cycle reached 6h41m against a 5m48s
// average.
const CF_HARD_TIMEOUT_MS = Number(process.env.CF_HARD_TIMEOUT_MS || 120000);

// Exit so the agent restarts us. process.exit is the reliable hammer: if the
// renderer or GPU is wedged, app.quit() can itself hang.
let restartRequested = false;
async function requestScraperRestart(reason, progress) {
  if (restartRequested) return;
  restartRequested = true;

  log(`[Cloudflare] HARD TIMEOUT after ${Math.round(CF_HARD_TIMEOUT_MS / 1000)}s: ${reason}`);
  log('[Cloudflare] Killing this Electron so the agent starts a clean one.');

  await sendHeartbeat({
    status: 'cloudflare_failed',
    message: `Hard timeout (${reason}). Restarting scraper.`,
    statsInc: { cloudflareFailures: 1 },
    progress,
  }).catch(() => {});

  // Let the heartbeat flush, try a graceful quit, then force it.
  setTimeout(() => {
    try { require('electron').app.quit(); } catch { /* ignore */ }
    setTimeout(() => process.exit(1), 2000);
  }, 1000);
}

const IS_CHALLENGE_JS = `
  (() => {
    const t = (document.body && document.body.innerText) || '';
    const titleCheck = document.title.toLowerCase().includes("just a moment");
    const formCheck  = !!document.querySelector('form[action*="cdn-cgi/challenge-platform"]');
    const textCheck  = t.includes("Checking your browser");
    // Interactive Turnstile variant seen in production: a literal button
    // reading "Verify you are human" rather than an auto-passing checkbox.
    const verifyCheck = t.includes("Verify you are human");
    const rayCheck   = t.includes("Cloudflare Ray ID") && titleCheck;
    return titleCheck || formCheck || textCheck || verifyCheck || rayCheck;
  })();
`;

// The interactive variant renders a real in-page button, not an iframe, so
// the widget finder below misses it. Locate it directly when present.
const FIND_VERIFY_BUTTON_JS = `
  (() => {
    const els = Array.from(document.querySelectorAll('button, input[type="button"], input[type="submit"], a, div[role="button"]'));
    const el = els.find(e => ((e.innerText || e.value || '') + '').trim().toLowerCase().startsWith('verify you are human'));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height, kind: 'button' };
  })();
`;

// Locate the Turnstile widget and return its viewport rect, but ONLY once it
// is actually rendered and interactive. While Cloudflare is still showing its
// spinner the iframe is either absent or collapsed to near-zero size, so a
// null here is exactly the "clicked too early" case we used to fail on.
const FIND_WIDGET_JS = `
  (() => {
    const sel = [
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[title*="Cloudflare"]',
      'iframe[title*="challenge"]',
      'iframe[title*="Widget containing"]'
    ].join(',');
    const ifr = document.querySelector(sel);
    if (!ifr) return null;

    const r = ifr.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) return null;       // still collapsed
    if (r.bottom <= 0 || r.right <= 0) return null;       // off-screen

    const st = getComputedStyle(ifr);
    if (st.visibility === 'hidden' || st.display === 'none') return null;
    if (parseFloat(st.opacity || '1') < 0.5) return null; // still fading in

    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })();
`;

// Poll the DOM until the widget is ready. Returns the rect, or null on timeout.
async function waitForWidget(win, maxWaitMs, hardDeadline = null) {
  let deadline = Date.now() + maxWaitMs;
  if (hardDeadline) deadline = Math.min(deadline, hardDeadline);
  let attempt = 0;
  while (Date.now() < deadline) {
    let rect = await execJS(win, FIND_WIDGET_JS, 4000).catch(() => null);
    if (!rect) {
      rect = await execJS(win, FIND_VERIFY_BUTTON_JS, 4000).catch(() => null);
      if (rect) log('[Cloudflare] Interactive "Verify you are human" button found');
    }
    if (rect) {
      log(`[Cloudflare] Widget ready after ${attempt} poll(s): ${Math.round(rect.width)}x${Math.round(rect.height)} at (${Math.round(rect.left)},${Math.round(rect.top)})`);
      return rect;
    }
    attempt++;
    await wait(500);
  }
  log(`[Cloudflare] Widget never became ready within ${maxWaitMs}ms`);
  return null;
}

// Convert the widget rect into absolute SCREEN coordinates for AHK.
// The checkbox sits near the left edge of the Turnstile widget, vertically
// centred, not in the middle of the box.
function widgetRectToScreenPoint(win, rect) {
  try {
    const content = win.getContentBounds();           // content origin on screen
    const zoom = win.webContents.getZoomFactor?.() || 1;

    // Turnstile checkbox sits near the left edge; a plain button is clicked
    // in the middle.
    const offsetX = rect.kind === 'button'
      ? rect.width / 2
      : Math.min(34, Math.max(20, rect.width * 0.11));
    const pageX = rect.left + offsetX;
    const pageY = rect.top + rect.height / 2;

    return {
      x: Math.round(content.x + pageX * zoom),
      y: Math.round(content.y + pageY * zoom),
    };
  } catch (err) {
    log('[Cloudflare] Could not map widget to screen coords:', err.message);
    return null;
  }
}

// After clicking, poll for the challenge to clear instead of sleeping a fixed
// amount. Returns true as soon as it is gone, so a fast solve is not padded
// out, and a slow one gets the full budget.
async function waitForChallengeCleared(win, maxWaitMs, hardDeadline = null) {
  let deadline = Date.now() + maxWaitMs;
  if (hardDeadline) deadline = Math.min(deadline, hardDeadline);
  while (Date.now() < deadline) {
    await wait(600);
    const still = await execJS(win, IS_CHALLENGE_JS, 4000).catch(() => true);
    if (!still) return true;
  }
  return false;
}

// progress: optional {queryIndex,queryTotal,queryName,jobIndex,jobTotal} passed
//           through to heartbeat so dashboard progress bars stay visible.
async function solveCloudflareIfPresent(win, botId, depth = 0, progress = null, hardDeadline = null) {
  // 4 attempts, whose growing budgets total roughly 110s, so they fill the
  // 2-minute ceiling instead of giving up at ~70s and restarting a solve that
  // might still have succeeded. Each wait is itself capped by hardDeadline,
  // so attempts can never overrun it.
  const MAX_ATTEMPTS = Number(process.env.CF_MAX_ATTEMPTS || 4);

  // Absolute wall-clock ceiling for this whole challenge, set on first entry
  // and carried through the retries.
  if (!hardDeadline) hardDeadline = Date.now() + CF_HARD_TIMEOUT_MS;

  if (Date.now() >= hardDeadline) {
    await requestScraperRestart('challenge not cleared in time', progress);
    return;
  }

  if (depth >= MAX_ATTEMPTS) {
    // Previously this returned and let the cycle continue against a page that
    // was still challenged, which produced multi-hour cycles. Restart instead.
    await requestScraperRestart(`${MAX_ATTEMPTS} attempts exhausted`, progress);
    return;
  }

  log('[Cloudflare] Checking...');

  const isCloudflare = await execJS(win, IS_CHALLENGE_JS, 4000).catch(() => false);

  if (!isCloudflare) {
    log('[Cloudflare] Passed.');
    await sendHeartbeat({ status: 'cloudflare_passed', message: 'Cloudflare Passed', progress });
    return;
  }

  await sendHeartbeat({
    status: 'cloudflare_detected',
    message: `Cloudflare detected, solving (attempt ${depth + 1}/${MAX_ATTEMPTS})`,
    progress,
  });
  log(`[Cloudflare] Detected. Attempt ${depth + 1}/${MAX_ATTEMPTS}`);

  const botSettings = await getBotSettings(botId);
  const waitBeforeClick = botSettings.cloudflareWaitBeforeClick || 3000;
  const waitAfterClick  = botSettings.cloudflareWaitAfterClick  || 5000;
  // Optional override if this field is ever added to bot settings.
  if (botSettings.cloudflareHardTimeoutMs && depth === 0) {
    hardDeadline = Date.now() + Number(botSettings.cloudflareHardTimeoutMs);
  }

  // Minimum settle so we are not racing the page's own first paint.
  await wait(Math.min(waitBeforeClick, 2000));

  // Wait for the widget to actually exist and be sized. This is the fix for
  // clicking while the spinner is still showing. Budget grows with each retry.
  const widgetBudget = waitBeforeClick + depth * 4000;
  const rect = await waitForWidget(win, widgetBudget, hardDeadline);

  win.focus();

  let point = null;
  if (rect) {
    point = widgetRectToScreenPoint(win, rect);
  }

  if (point) {
    log(`[Cloudflare] Clicking real checkbox at screen (${point.x}, ${point.y})`);
    await runAhkClick(point.x, point.y);
  } else {
    // Widget not found. Could be a different challenge variant, so still try
    // the legacy screen-percentage estimate rather than giving up outright.
    log('[Cloudflare] Widget not located, falling back to estimated position');
    await runAhkClick();
  }

  const cleared = await waitForChallengeCleared(win, waitAfterClick + 4000, hardDeadline);
  if (cleared) {
    log('[Cloudflare] Cleared after click.');
    await sendHeartbeat({ status: 'cloudflare_passed', message: 'Cloudflare Passed', progress });
    return;
  }

  log('[Cloudflare] Still challenged, retrying.');
  return await solveCloudflareIfPresent(win, botId, depth + 1, progress, hardDeadline);
}

// Pass coordinates to AHK as %1% and %2%. With no args the script falls back
// to its own screen-percentage estimate.
function runAhkClick(x = null, y = null) {
  return new Promise((resolve) => {
    const ahkPath = path.resolve(__dirname, '..', 'click.ahk');
    const args = (x !== null && y !== null) ? ` ${x} ${y}` : '';
    log('[AHK] Running:', ahkPath, args.trim() || '(estimated position)');

    exec(`"${ahkPath}"${args}`, { shell: true, timeout: 30000 }, (error) => {
      if (error) {
        // Non-fatal: AHK often returns non-zero even after running correctly.
        console.error('[AHK] exec error (non-fatal):', error.message);
      }
      resolve();
    });
  });
}

module.exports = { solveCloudflareIfPresent };
