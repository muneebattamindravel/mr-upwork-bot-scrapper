const { BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const { log } = require('./utils');

// ── Resource blocking ────────────────────────────────────────────────────────
// The scraper reads text out of the DOM. Images, fonts, media and analytics
// are pure overhead: they cost bandwidth, memory and (worst on a 1 vCPU box)
// CPU to decode and execute.
//
// Deliberately NOT blocked:
//   stylesheet - the Cloudflare widget must lay out correctly, because we
//                click it at real screen coordinates
//   script     - Upwork renders job content client-side, and the Cloudflare
//                challenge is entirely JS
//   xhr/fetch  - that is where the job data arrives
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'media', 'font', 'object']);

// Analytics, ads and session-replay. Session replay (hotjar, fullstory,
// clarity) is especially expensive: it serialises the whole DOM continuously.
//
// DELIBERATELY NOT LISTED, learned the hard way: optimizely and launchdarkly.
// Optimizely ships an anti-flicker snippet that hides the page (body opacity 0)
// until its script loads and then reveals it. Blocking the script leaves the
// page hidden forever, which presents as a blank white window with a correct
// title. LaunchDarkly is feature flags, which SPAs often await before they
// render. Never block anything that can gate rendering; only block things that
// purely observe.
const BLOCKED_HOST_PATTERNS = [
  'google-analytics.com', 'googletagmanager.com', 'doubleclick.net',
  'googlesyndication.com', 'googleadservices.com', 'adservice.google.',
  'facebook.net', 'facebook.com/tr', 'connect.facebook',
  'hotjar.com', 'fullstory.com', 'clarity.ms', 'mouseflow.com',
  'segment.com', 'segment.io', 'mixpanel.com', 'amplitude.com',
  'sentry.io', 'bugsnag.com', 'newrelic.com', 'nr-data.net',
  'datadoghq.com', 'quantserve.com', 'scorecardresearch.com',
  'bing.com/bat', 'ads.linkedin.com', 'px.ads.linkedin.com',
  'snap.licdn.com', 'tiktok.com/i18n/pixel', 'pinterest.com/ct',
];

// Must always load, even if a pattern above would otherwise match.
const ALWAYS_ALLOW = [
  'challenges.cloudflare.com',
  'cdn-cgi',
];

function attachResourceBlocking(ses, label = '') {
  // Kill switch: set SCRAPER_OPTIMIZATIONS=off and restart to disable all
  // blocking without a code change or deploy.
  if (String(process.env.SCRAPER_OPTIMIZATIONS || '').toLowerCase() === 'off') {
    log(`[ResourceBlock${label}] DISABLED via SCRAPER_OPTIMIZATIONS=off`);
    return;
  }

  let blocked = 0;
  let allowed = 0;

  ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    const url = details.url || '';

    if (ALWAYS_ALLOW.some((a) => url.includes(a))) {
      allowed++;
      return callback({ cancel: false });
    }
    if (BLOCKED_RESOURCE_TYPES.has(details.resourceType)) {
      blocked++;
      return callback({ cancel: true });
    }
    if (BLOCKED_HOST_PATTERNS.some((h) => url.includes(h))) {
      blocked++;
      return callback({ cancel: true });
    }
    allowed++;
    callback({ cancel: false });
  });

  // Periodic tally so the saving is visible without extra tooling.
  setInterval(() => {
    if (blocked + allowed === 0) return;
    const pct = Math.round((blocked / (blocked + allowed)) * 100);
    log(`[ResourceBlock${label}] ${blocked} blocked / ${allowed} allowed (${pct}% of requests dropped)`);
    blocked = 0; allowed = 0;
  }, 5 * 60 * 1000).unref?.();

  log(`[ResourceBlock${label}] Active: images, media, fonts and analytics are blocked`);
}

async function createBrowserWindow(session, screen) {

  const ses = session.defaultSession;

  const cookiePath = path.join(__dirname, '../upwork_cookies.json');
  const fileContent = fs.readFileSync(cookiePath, 'utf-8').replace(/^\uFEFF/, '');

  try {
    const cookies = JSON.parse(fileContent);

    for (const c of cookies) {
      try {
        await ses.cookies.set({
          url: 'https://www.upwork.com',
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          secure: c.secure,
          httpOnly: c.httpOnly,
          sameSite: c.sameSite || 'Lax',
          expirationDate: c.expirationDate
        });
      } catch (err) {
        console.error(`❌ Error setting cookie: ${c.name}`, err.message);
      }
    }

    log('[Debug] Cookies injected.');
  } catch (err) {
    console.error('❌ Error parsing cookies JSON:', err.message);
  }

  const { width, height } = screen.getPrimaryDisplay().workAreaSize;

  const win = new BrowserWindow({
    x: 0,
    y: 0,
    width: Math.floor(width / 2),
    height,
    webPreferences: {
      session: ses,
      preload: path.join(__dirname, '../preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  attachResourceBlocking(ses, ':login');

  return win;
}

// async function createBrowserWindowNoLogin(session, screen) {

//   const ses = session.defaultSession;

//   const { width, height } = screen.getPrimaryDisplay().workAreaSize;

//   const win = new BrowserWindow({
//     x: 0,
//     y: 0,
//     width: Math.floor(width / 2),
//     height,
//     webPreferences: {
//       session: ses,
//       preload: path.join(__dirname, '../preload.js'),
//       nodeIntegration: false,
//       contextIsolation: true
//     }
//   });

//   return win;
// }

async function createBrowserWindowNoLogin(session, screen) {

  // 🔒 Create incognito (non-persistent) session
  const incognitoSession = session.fromPartition('incognito');

  const { width, height } = screen.getPrimaryDisplay().workAreaSize;;

  const win = new BrowserWindow({
    x: 0,
    y: 0,
    width: Math.floor(width / 2),
    height,
    webPreferences: {
      session: incognitoSession,
      preload: path.join(__dirname, '../preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  attachResourceBlocking(incognitoSession, '');

  await incognitoSession.clearCache();
  await incognitoSession.clearStorageData();

  return win;
}

module.exports = { createBrowserWindow, createBrowserWindowNoLogin, attachResourceBlocking };
