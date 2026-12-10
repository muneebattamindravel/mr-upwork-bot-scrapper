require('dotenv').config();
// Electron-based Upwork scraper — entry point for main.js (renderer).
// v2.2.0 — disable GPU (EC2 has no real GPU; GPU crash → executeJavaScript deadlock → freeze)
//           execJS() timeout wrapper prevents executeJavaScript from hanging forever
const path = require('path');
const fs   = require('fs');
const { app, session, screen } = require('electron');

// ─── GPU / hardware acceleration ─────────────────────────────────────────────
// EC2 instances have no real GPU. Electron's GPU process eventually crashes
// (exit_code=-107, "GPU process isn't usable. Goodbye.") which makes subsequent
// win.webContents.executeJavaScript() calls hang forever — deadlocking the cycle.
// Disabling hardware acceleration before app.whenReady() prevents this entirely.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('disable-software-rasterizer');

// ─── Low-memory tuning for a 1 vCPU / 1 GB burstable box ─────────────────────
// All of this is skipped when SCRAPER_OPTIMIZATIONS=off, so a bad flag can be
// ruled out in one restart without a deploy.
if (String(process.env.SCRAPER_OPTIMIZATIONS || '').toLowerCase() !== 'off') {
// Chromium assumes a desktop. On this instance its defaults exhaust RAM and
// burn the CPU credits the box needs to stay responsive; once credits are
// gone it is throttled to ~10% of a core and even `tasklist` takes 15s.
//
// NOTE: a --max-old-space-size=256 cap was tried here and removed. Upwork is
// a heavy React SPA and a renderer that hits the cap dies, which presents as
// a blank page. The memory saving was marginal next to blocking images, so it
// is not worth the failure mode.
//
// One renderer. We only ever drive a single window.
app.commandLine.appendSwitch('renderer-process-limit', '1');
// Bound the disk cache (default scales with free disk and competes for IO).
app.commandLine.appendSwitch('disk-cache-size', String(32 * 1024 * 1024));
app.commandLine.appendSwitch('media-cache-size', String(4 * 1024 * 1024));
// Subsystems a scraper never uses, each of which costs memory and wakeups.
app.commandLine.appendSwitch('disable-extensions');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-default-apps');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('no-first-run');
app.commandLine.appendSwitch('no-default-browser-check');
app.commandLine.appendSwitch('metrics-recording-only');
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('disable-features',
  'Translate,BackForwardCache,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,CalculateNativeWinOcclusion');
} else {
  console.log('[Optimizations] DISABLED via SCRAPER_OPTIMIZATIONS=off');
}
// ─────────────────────────────────────────────────────────────────────────────
const { createBrowserWindow, createBrowserWindowNoLogin } = require('./modules/browser');
const { solveCloudflareIfPresent } = require('./modules/cloudflareSolver');
const { scrapeJobFeed } = require('./modules/feedScraper');
const { scrapeJobDetail } = require('./modules/detailScraper');
const { sendHeartbeat, startHeartbeatInterval } = require('./modules/heartbeat');
const { /*isLoginPage,*/ shouldVisitJob, postJobToBackend, wait, log } = require('./modules/utils');
const { getBotSettings } = require('./modules/botSettings');
const guard = require('./modules/resourceGuard');

// HTML dumps disabled — each capture pulls the full page HTML out of the
// renderer (often megabytes per write) and saturates IO on the small EC2.
// Uncomment if you need to debug a new extraction failure mode.
// const FEED_DUMP_DIR    = path.join(__dirname, 'feed-dumps');
// const SKIPPED_DUMP_DIR = path.join(__dirname, 'skipped-dumps');
// if (!fs.existsSync(FEED_DUMP_DIR))    fs.mkdirSync(FEED_DUMP_DIR);
// if (!fs.existsSync(SKIPPED_DUMP_DIR)) fs.mkdirSync(SKIPPED_DUMP_DIR);

const botId = process.env.BOT_ID || 'bot-001';

let win;
let settings;
let jobList = [];
let cycleCount = 0; // incremented at the start of each cycle — shown in dashboard as "Cycle #N"

// ─── Freeze-safe loadURL ─────────────────────────────────────────────────────
// win.loadURL() with no timeout is the #1 cause of scraper freezes: if a page
// never responds (Upwork rate-limit, network hiccup, CF infinite loop) the
// entire cycle hangs forever awaiting a Promise that never resolves.
// This wrapper races the navigation against a hard timeout (default 35s).
// On timeout it rejects so the calling try/catch can skip the job and move on.
async function loadURLWithTimeout(win, url, timeout = 35000) {
  return Promise.race([
    win.loadURL(url),
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error(`[loadURL] Navigation timeout after ${timeout / 1000}s`)),
        timeout
      )
    ),
  ]);
}

// ─── Safe executeJavaScript wrapper ──────────────────────────────────────────
// win.webContents.executeJavaScript() can hang forever if the render process is
// in a bad state (e.g. after a GPU crash). This wrapper races the call against a
// hard timeout so a deadlocked renderer can't freeze the whole cycle.
async function execJS(win, code, timeout = 5000) {
  return Promise.race([
    win.webContents.executeJavaScript(code),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`[execJS] Timeout after ${timeout}ms`)), timeout)
    ),
  ]);
}
// ─────────────────────────────────────────────────────────────────────────────

// ─── Phase 1: Event-driven page load ─────────────────────────────────────────
// Waits for the page to fully load (did-finish-load event) rather than sleeping
// a fixed number of ms. Falls back to `timeout` ms if the event never fires.
// Checks document.readyState first in case the page already loaded before we
// attached the listener (can happen on fast loads / cached pages).
async function waitForPageLoad(win, timeout = 8000) {
  try {
    const readyState = await execJS(win, 'document.readyState', 3000);
    if (readyState === 'complete') return;
  } catch { /* ignore — page context may not be ready yet */ }

  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeout);
    win.webContents.once('did-finish-load', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// ─── Blank-page guard ────────────────────────────────────────────────────────
// A page can "load" (title set, readyState complete) and still render nothing:
// a renderer OOM, a blocked render-gating script, or an invisible body. That
// presents as a blank white window and, before this check existed, the cycle
// carried on against it and found nothing, over and over.
//
// Returns { blank, textLen, bodyHidden, title }.
async function inspectPageRender(win) {
  try {
    return await execJS(win, `
      (() => {
        const b = document.body;
        if (!b) return { blank: true, textLen: 0, bodyHidden: false, title: document.title || '', reason: 'no body' };
        const txt = (b.innerText || '').trim();
        const cs = getComputedStyle(b);
        // Anti-flicker snippets hide the body until their script loads. If that
        // script is blocked or fails, the page stays invisible forever.
        const hidden = cs.visibility === 'hidden'
                    || cs.display === 'none'
                    || parseFloat(cs.opacity || '1') < 0.1;
        return {
          blank: txt.length < 200 || hidden,
          textLen: txt.length,
          bodyHidden: hidden,
          title: document.title || '',
          reason: hidden ? 'body hidden by CSS' : (txt.length < 200 ? 'almost no text' : '')
        };
      })()
    `, 5000);
  } catch (err) {
    return { blank: true, textLen: 0, bodyHidden: false, title: '', reason: 'execJS failed: ' + err.message };
  }
}

// Count consecutive blank feed renders. A single blank page can be a hiccup;
// several in a row means the browser is in a bad state and only a fresh
// process will clear it.
let consecutiveBlankPages = 0;
const MAX_CONSECUTIVE_BLANK = Number(process.env.MAX_CONSECUTIVE_BLANK || 3);

async function guardAgainstBlankPage(win, context) {
  const r = await inspectPageRender(win);
  if (!r.blank) {
    consecutiveBlankPages = 0;
    return true;
  }

  consecutiveBlankPages++;
  log(`[BlankGuard] ${context} rendered blank (${r.reason}; text=${r.textLen} chars, hidden=${r.bodyHidden}, title="${r.title}") [${consecutiveBlankPages}/${MAX_CONSECUTIVE_BLANK}]`);

  if (r.bodyHidden) {
    // Strong signal that a render-gating third-party script did not load.
    log('[BlankGuard] Body is hidden by CSS. A render-gating script (anti-flicker / feature flags) probably failed to load. Consider SCRAPER_OPTIMIZATIONS=off to rule out request blocking.');
  }

  if (consecutiveBlankPages >= MAX_CONSECUTIVE_BLANK) {
    log('[BlankGuard] Too many blank renders in a row — recycling the browser process.');
    await sendHeartbeat({
      status: 'job_load_failed',
      message: `Blank page x${consecutiveBlankPages} (${r.reason}) — recycling scraper`,
    }).catch(() => {});
    guard.recycleNow(`blank page x${consecutiveBlankPages}: ${r.reason}`, sendHeartbeat);
    await wait(20000);
  }
  return false;
}

// ─── Wait for Upwork SPA to render job description ───────────────────────────
// For detail pages: did-finish-load fires when the JS bundle loads, but Vue.js
// then makes an API call to fetch the job and renders description asynchronously.
// Poll every 400ms until data-test="Description" has visible text (> 20 chars),
// or give up after `timeout` ms. This prevents blank descriptions from pages
// captured mid-render (was the #1 cause of empty description field in DB).
async function waitForJobDescription(win, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const len = await execJS(win, `
        (() => {
          const el = document.querySelector('[data-test="Description"]');
          return el ? (el.innerText || '').trim().length : 0;
        })()
      `, 4000);
      if (len > 20) {
        log(`[Detail] Description rendered in DOM (${len} chars)`);
        return true;
      }
    } catch { /* page context not ready yet */ }
    await wait(400);
  }
  log(`[Detail] Timeout waiting for description — scraping whatever is in DOM`);
  return false;
}

// ─── Wait for Upwork SPA to render job cards ─────────────────────────────────
// did-finish-load fires when the JS bundle loads, but Upwork's React app then
// makes an API call to fetch jobs and renders the cards asynchronously.
// This polls the DOM every 500ms until actual job links (/jobs/~...) appear,
// or gives up after `timeout` ms. Fixes missed jobs due to SPA hydration lag.
async function waitForJobLinks(win, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      // Upwork job URLs: /jobs/Title_~ID or /jobs/~ID — always contain ~ but
      // never directly after /jobs/ in slug form. Use /jobs/ + ~ filter.
      const count = await execJS(win,
        `Array.from(document.querySelectorAll('a[href*="/jobs/"]'))
           .filter(a => { const p = a.href.split('?')[0]; return p.includes('~') && !p.includes('/nx/'); }).length`,
        4000
      );
      if (count > 0) {
        log(`[Feed] Job links appeared in DOM (${count} found)`);
        return count;
      }
    } catch { /* page context not ready yet */ }
    await wait(500);
  }
  log(`[Feed] Timeout waiting for job links — scraping whatever is in DOM`);
  return 0;
}

app.whenReady().then(async () => {
  settings = await getBotSettings(botId);
  win = await createBrowserWindowNoLogin(session, screen);
  startHeartbeatInterval(settings.heartbeatInterval);
  log('[🧠 Bot Ready]');
  await startCycle();
});

async function startCycle() {
  while (true) {
    try {

      jobList = [];
      jobList.length = 0;
      cycleCount++;

      // Sample CPU/clock so we can size the post-cycle idle from real duty.
      const cycleCpuStart = guard.cpuSnapshot();
      const cycleWallStart = Date.now();

      settings = await getBotSettings(botId);

      await sendHeartbeat({ status: 'navigating_feed', message: `Starting cycle #${cycleCount}` });

      const maxJobs = settings.perPage || 50;

      // IMP S7: multi-query sweep — run ALL queries in one cycle for full tech coverage.
      // settings.searchQueries entries are either {name, url} objects (new) or plain URL strings (old).
      // Keyword mode (customQuery=true) builds a single synthetic {name, url} from searchQuery text.
      let queries; // always an array of {name: String, url: String}
      if (settings.customQuery) {
        const q = settings.searchQuery?.trim() || '';
        queries = [{ name: q || 'All Jobs', url: q }];
      } else {
        const raw = (settings.searchQueries && settings.searchQueries.length > 0)
          ? settings.searchQueries
          : (settings.searchQuery?.trim() ? [settings.searchQuery.trim()] : []);
        const legacyNames = settings.searchQueryNames || [];
        queries = raw.map((q, i) =>
          typeof q === 'string'
            ? { name: legacyNames[i] || `Category ${i + 1}`, url: q }
            : { name: q.name || `Category ${i + 1}`, url: q.url || '' }
        );
      }

      log(`[🔍 Multi-Query] Running ${queries.length} search queries this cycle`);

      let totalScraped    = 0;
      let cycleDuplicates = 0;
      let cycleFeedFound  = 0;
      let cycleFiltered   = 0;
      let cycleLoadErrors = 0;
      let lastQueryName   = '';   // persisted to cycle_complete so dashboard shows last category name

      for (let qi = 0; qi < queries.length; qi++) {
        const queryItem = queries[qi];             // {name, url}
        const queryName = queryItem.name || `Category ${qi + 1}`;
        const query     = queryItem.url  || '';
        lastQueryName   = queryName;              // track so cycle_complete can reference it

        log(`[Query ${qi + 1}/${queries.length}] "${queryName}" — ${query || '(all)'}`);

        // ── Progress helper — builds the full progress payload including live running totals.
        // Defined inside the qi loop so queryName is always the current category.
        // The counter variables (cycleFeedFound etc.) are captured by reference, so calling
        // mkProg() always reflects their current values at the time of the call.
        const mkProg = (jIdx, jTotal) => ({
          queryIndex: qi + 1,
          queryTotal: queries.length,
          queryName,
          jobIndex:  jIdx,
          jobTotal:  jTotal,
          found:     cycleFeedFound,
          newJobs:   totalScraped,
          dupes:     cycleDuplicates,
          filtered:  cycleFiltered,
        });

        let url;
        if (query.startsWith('http')) {
          const builtUrl = new URL(query);
          builtUrl.searchParams.set('per_page', maxJobs.toString());
          builtUrl.searchParams.set('sort', 'recency');
          builtUrl.searchParams.set('location_type', 'worldwide');
          url = builtUrl.toString();
        } else {
          const baseUrl = new URL('https://www.upwork.com/nx/search/jobs/');
          baseUrl.searchParams.set('page', '1');
          baseUrl.searchParams.set('per_page', maxJobs.toString());
          baseUrl.searchParams.set('sort', 'recency');
          baseUrl.searchParams.set('location_type', 'worldwide');
          if (query) baseUrl.searchParams.set('q', query);
          url = baseUrl.toString();
        }

        log(`🔍 Feed URL: ${url}`);

        await sendHeartbeat({
          status: 'navigating_feed',
          message: `Loading ${queryName}`,
          progress: mkProg(0, 0),
        });
        await loadURLWithTimeout(win, url);

        // ── Phase 1: event-driven feed load ───────────────────────────────────
        // Order matters:
        // 1. waitForPageLoad — JS bundle finished loading
        // 2. solveCloudflareIfPresent — if CF challenge page, solve it first.
        //    CF solver waits cloudflareWaitAfterClick (5s) then re-checks.
        //    After it returns, the real Upwork page is loading.
        // 3. waitForJobLinks — poll until React renders job cards. This covers
        //    both normal load and post-CF load in one step.
        // 4. Grace period fallback — only if waitForJobLinks timed out entirely
        //    (e.g. CF couldn't be solved, or page returned no results).
        await waitForPageLoad(win, 10000);
        await solveCloudflareIfPresent(win, botId, 0, mkProg(0, 0));
        const domReady = await waitForJobLinks(win, 15000);
        if (!domReady) {
          const feedWait = settings.waitAfterFeedPageLoad ?? 2000;
          if (feedWait > 0) await wait(feedWait);
        }
        // ──────────────────────────────────────────────────────────────────────

        // Feed page HTML dump — disabled (heavy IO, only useful for debugging).
        // Uncomment to capture full feed HTML to feed-dumps/feed_dump_q<N>_<timestamp>.html
        // try {
        //   const feedHtml = await execJS(win, 'document.documentElement.outerHTML', 8000);
        //   const dumpName = `feed_dump_q${qi + 1}_${Date.now()}.html`;
        //   fs.promises.writeFile(path.join(FEED_DUMP_DIR, dumpName), feedHtml, 'utf-8')
        //     .then(() => log(`[FeedDump] Saved: ${dumpName}`))
        //     .catch(e => log('[FeedDump] Write failed:', e.message));
        // } catch (e) {
        //   log('[FeedDump] Capture failed:', e.message);
        // }

        await sendHeartbeat({
          status: 'scraping_feed',
          message: `Scanning feed — ${queryName}`,
          progress: mkProg(0, 0),
        });

        // ── Paginated feed scraping ─────────────────────────────────────────────
        // Upwork caps unauthenticated feed at 10 jobs per page regardless of
        // per_page param. To honour maxJobs (e.g. 30), we load pages 2, 3, …
        // using paging_offset until we have enough unique links or run out of results.
        const UPWORK_PAGE_CAP = 10; // server-side cap for unauthenticated users
        const pagesNeeded = Math.ceil(maxJobs / UPWORK_PAGE_CAP);

        jobList = await scrapeJobFeed(win, botId);
        log(`🟡 "${queryName}" — page 1: ${jobList.length} jobs`);

        for (let pg = 2; pg <= pagesNeeded && jobList.length < maxJobs; pg++) {
          const pageUrl = new URL(url);
          pageUrl.searchParams.set('paging_offset', String((pg - 1) * UPWORK_PAGE_CAP));
          pageUrl.searchParams.set('per_page', '10');

          await sendHeartbeat({
            status: 'scraping_feed',
            message: `Scanning feed — ${queryName} (page ${pg}/${pagesNeeded})`,
            progress: mkProg(0, 0),
          });

          await loadURLWithTimeout(win, pageUrl.toString());
          await waitForPageLoad(win, 10000);
          await solveCloudflareIfPresent(win, botId, 0, mkProg(0, 0));
          const pgReady = await waitForJobLinks(win, 15000);
          if (!pgReady) {
            log(`[Feed] Page ${pg} didn't load — stopping pagination`);
            break;
          }

          // Extract links directly (same logic as feedScraper.js)
          const existingUrls = new Set(jobList.map(j => j.url));
          // Verify the feed actually rendered before trying to scrape it.
          await guardAgainstBlankPage(win, 'Feed page');

          const pageJobs = await execJS(win, `
            Array.from(document.querySelectorAll('a[href*="/jobs/"]'))
              .filter(a => {
                const p = a.href.split('?')[0];
                return p.includes('~') && !p.includes('/nx/') && a.innerText.trim().length > 10;
              })
              .map(a => ({ title: a.innerText.trim(), url: a.href.split('?')[0] }));
          `, 8000);

          const newLinks = (pageJobs || []).filter(j => !existingUrls.has(j.url));
          log(`[Feed] "${queryName}" page ${pg}: ${pageJobs.length} found, ${newLinks.length} new`);
          if (newLinks.length === 0) break; // end of results
          jobList = [...jobList, ...newLinks];
        }

        jobList = jobList.slice(0, maxJobs); // final cap
        log(`🟡 "${queryName}" — total after pagination: ${jobList.length} jobs`);
        // ──────────────────────────────────────────────────────────────────────

        cycleFeedFound += jobList.length;

        for (let i = 0; i < jobList.length; i++) {

          const job = jobList[i];

          // Skip any URL that is the feed page itself
          if (!job.url || job.url.split('?')[0].includes('/search/jobs/')) {
            log(`[Skip] Invalid or feed URL detected, skipping: ${job.url}`);
            continue;
          }

          const shouldVisit = await shouldVisitJob(job.url.split('?')[0]);
          if (!shouldVisit) {
            log(`[Skip] Already exists: ${job.url.split('?')[0]}`);
            cycleDuplicates++;
            // Send heartbeat so job counter advances on dashboard — without this,
            // dupe-skipped jobs are invisible and the counter appears frozen.
            await sendHeartbeat({
              status: 'visiting_job_detail',
              message: `Duplicate — skipping`,
              jobUrl: job.url.split('?')[0],
              progress: mkProg(i + 1, jobList.length),
            });
            await wait(300);
            continue;
          }

          await sendHeartbeat({
            status: 'visiting_job_detail',
            message: job.title,
            jobUrl: job.url.split('?')[0],
            progress: mkProg(i + 1, jobList.length),
          });
          const safeUrl = job.url.split('?')[0];

          try {
            await loadURLWithTimeout(win, safeUrl);
          } catch (err) {
            console.error('[❌ Load Error]', safeUrl, err.message);
            await sendHeartbeat({
              status: 'job_load_failed',
              message: 'Failed to load job page',
              jobUrl: safeUrl,
              progress: mkProg(i + 1, jobList.length),
            });
            cycleLoadErrors++;
            continue;
          }

          // ── Phase 1: event-driven job detail load ──────────────────────────
          // waitForPageLoad — JS bundle finished loading
          // solveCloudflareIfPresent — handle CF challenge if shown
          // waitForJobDescription — poll until Vue.js renders the description
          //   text into data-test="Description" (replaces fixed grace period).
          //   This is the key fix for blank descriptions: did-finish-load fires
          //   when the bundle loads, but the description API call + render takes
          //   longer on some pages. Polling ensures we always capture real content.
          await waitForPageLoad(win, 8000);
          await solveCloudflareIfPresent(win, botId, 0, mkProg(i + 1, jobList.length));
          await waitForJobDescription(win, 12000);
          // ──────────────────────────────────────────────────────────────────

          const htmlLengthCheck = await execJS(win, 'document.documentElement.outerHTML.length', 5000).catch(() => 0);
          const htmlThreshold = settings.htmlLengthThreshold || 10000;

          if (htmlLengthCheck < htmlThreshold) {
            log(`[Warn] Job page may not be fully loaded (${htmlLengthCheck} < ${htmlThreshold}). Waiting extra...`);
            await wait(settings.waitIfHtmlThresholdFailed || 1000);
          }

          await sendHeartbeat({
            status: 'scraping_job',
            message: job.title,
            jobUrl: safeUrl,
            progress: mkProg(i + 1, jobList.length),
          });

          const details = await scrapeJobDetail(win, i, safeUrl);

          if (!details || !details.title) {
            const reason = !details ? 'scraper-null' : 'no-title';
            log(`[Skip] No extractable content — ${reason} — url=${safeUrl}`);

            // Skipped-job HTML dump — disabled (heavy IO). The common failure modes
            // (login wall / private listing) are well-understood now. Re-enable
            // when investigating a new extraction failure.
            // try {
            //   const skippedHtml = await execJS(win, 'document.documentElement.outerHTML', 8000);
            //   const urlSlug = safeUrl.replace(/[^a-zA-Z0-9]/g, '_').slice(-60);
            //   const dumpName = `skipped_${Date.now()}_${reason}_${urlSlug}.html`;
            //   fs.promises.writeFile(path.join(SKIPPED_DUMP_DIR, dumpName), skippedHtml, 'utf-8')
            //     .then(() => log(`[SkippedDump] Saved: ${dumpName}`))
            //     .catch(e => log('[SkippedDump] Write failed:', e.message));
            // } catch (e) {
            //   log('[SkippedDump] Capture failed:', e.message);
            // }

            await sendHeartbeat({
              status: 'job_filtered',
              message: `Filtered: ${reason}`,
              jobUrl: safeUrl,
              progress: mkProg(i + 1, jobList.length),
            });
            cycleFiltered++;
            continue;
          }

          // mainCategory = top-level Upwork cluster (e.g. "Web, Mobile & Software Dev")
          // jobCategory  = specific category parsed from the job's own detail page
          jobList[i] = { ...job, ...details, mainCategory: queryName };
          log(`[✅ Q${qi + 1} Job ${i + 1}]`, jobList[i].title);

          await sendHeartbeat({
            status: 'saving_to_db',
            message: `Saving: ${jobList[i].title}`,
            jobUrl: safeUrl,
            progress: mkProg(i + 1, jobList.length),
          });
          await postJobToBackend(jobList[i]);
          totalScraped++;

          // ── Phase 1: minimal fixed between-job delay ───────────────────────
          // No login = no per-job rate limit at the individual job level.
          // A small courtesy pause prevents hammering; natural page load time
          // (handled by waitForPageLoad above) already provides the main pacing.
          const betweenDelay = settings.delayBetweenJobsScrapingMin ?? 300;
          if (betweenDelay > 0) await wait(betweenDelay);
          // ──────────────────────────────────────────────────────────────────
        }

        log(`[Query ${qi + 1} done] Moving to next query...`);
      }

      await sendHeartbeat({
        status: 'cycle_complete',
        message: `Cycle #${cycleCount} done — ${totalScraped} new · ${cycleDuplicates} dupes · ${cycleFeedFound} found`,
        // Keep lastQueryName so dashboard still shows category name during idle/between cycles
        progress: { queryIndex: queries.length, queryTotal: queries.length, queryName: lastQueryName, jobIndex: 0, jobTotal: 0, found: cycleFeedFound, newJobs: totalScraped, dupes: cycleDuplicates, filtered: cycleFiltered },
        statsInc: {
          cyclesCompleted:      1,
          feedPagesLoaded:      queries.length,
          feedJobsFound:        cycleFeedFound,
          duplicateJobsSkipped: cycleDuplicates,
          jobsFiltered:         cycleFiltered,
          jobLoadErrors:        cycleLoadErrors,
        },
        statsSet: {
          lastCycleJobsScraped: totalScraped,
          lastCycleDuplicates:  cycleDuplicates,
          lastCycleFeedFound:   cycleFeedFound,
          lastCycleFiltered:    cycleFiltered,
        }
      });

      // ── Phase 1: adaptive cycle delay ─────────────────────────────────────
      // If the entire cycle yielded zero new jobs (all dupes), the feed hasn't
      // refreshed — waiting the normal 10-20s before hammering it again is pointless.
      // Instead, wait `staleCycleDelayMs` (default 5 min) to give the feed time to
      // accumulate fresh postings.
      // If new jobs were found, use the normal short cycleDelay so we catch the
      // next batch quickly.
      const isStale = totalScraped === 0 && cycleFeedFound > 0;

      let delay;
      if (isStale) {
        delay = settings.staleCycleDelayMs ?? 300000; // 5 minutes
        log(`[Cycle] Feed stale (0/${cycleFeedFound} new) — sleeping ${(delay / 1000 / 60).toFixed(1)} min before retry`);
      } else {
        const minDelay = settings.cycleDelayMin ?? 10000;
        const maxDelay = settings.cycleDelayMax ?? 20000;
        delay = minDelay + Math.floor(Math.random() * Math.max(0, maxDelay - minDelay));
        log(`[Cycle] ${totalScraped} new jobs — sleeping ${(delay / 1000).toFixed(1)}s before next cycle`);
      }
      // ──────────────────────────────────────────────────────────────────────

      // ── Resource guard ────────────────────────────────────────────────────
      // Burstable instances earn CPU credits only while idle. Running back to
      // back at 10-20s delay drains them, the box gets throttled, and
      // everything (page loads, Cloudflare, even tasklist) starts timing out.
      // Size the idle from measured duty so the average stays sustainable.
      const cycleMs  = Date.now() - cycleWallStart;
      const busyFrac = guard.cpuBusyFraction(cycleCpuStart, guard.cpuSnapshot());
      const mem      = guard.memorySnapshot();

      log(`[ResourceGuard] cycle #${cycleCount} took ${(cycleMs / 1000).toFixed(0)}s · ${guard.describe(mem, busyFrac)}`);

      const adaptiveIdle = guard.adaptiveIdleMs(cycleMs, busyFrac, {
        cpuTargetPercent:  settings.cpuTargetPercent,
        maxAdaptiveIdleMs: settings.maxAdaptiveIdleMs,
      });
      if (adaptiveIdle > delay) {
        log(`[ResourceGuard] CPU duty ${Math.round(busyFrac * 100)}% is above target — extending idle ${(delay / 1000).toFixed(0)}s → ${(adaptiveIdle / 1000).toFixed(0)}s to let burst credits recover`);
        delay = adaptiveIdle;
      }

      // Free what Chromium is holding before we sit idle.
      try {
        const ses = win?.webContents?.session;
        if (ses) {
          await ses.clearCache();
          log('[ResourceGuard] Renderer cache cleared');
        }
      } catch (e) {
        log('[ResourceGuard] Cache clear failed (non-fatal):', e.message);
      }

      // Recycle the whole process periodically. Chromium leaks steadily and a
      // fresh process is the only reliable way to reclaim it. The agent
      // supervisor restarts us, so exiting IS the recycle.
      const recycleReason = guard.shouldRecycle(cycleCount, {
        recycleAfterCycles:  settings.recycleAfterCycles,
        recycleAfterMinutes: settings.recycleAfterMinutes,
        recycleFreeMemMb:    settings.recycleFreeMemMb,
        recycleRssMb:        settings.recycleRssMb,
      });
      if (recycleReason) {
        guard.recycleNow(recycleReason, sendHeartbeat);
        await wait(15000);   // recycleNow exits; this just parks the loop
        return;
      }
      // ──────────────────────────────────────────────────────────────────────

      await sendHeartbeat({ status: 'idle', message: `Sleeping for ${(delay / 1000).toFixed(1)}s before next cycle` });
      await wait(delay);


    } catch (err) {
      console.error('[❌ Cycle Error]', err.message);
      await sendHeartbeat({ status: 'cycle_error', message: err.message });
      await wait(15000);
    }
  }
}
