import { test } from '@playwright/test';
import fs from 'fs';
import path from 'path';

// ---- Everything is read from report_users.json ----
const DATA_FILE = path.join(__dirname, 'report_users.json');
const RESULTS_DIR = path.join(__dirname, 'results');

const {
  baseUrl,
  reportUrl,
  reportReadySelector,                  // optional: element that only appears when report data is shown
  reportTimeoutSeconds,                 // from JSON: test FAILS if the report is not fully loaded within this time
  reportOpenWaitSeconds,                // from JSON: pause after "View Report" is clicked, before the report is checked
  users,
} = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
if (!reportTimeoutSeconds) {
  throw new Error('report_users.json must have "reportTimeoutSeconds", for example: "reportTimeoutSeconds": 300');
}

// ---- Browser choice (not in the JSON) ----
// Pool = the project names in your playwright.config.js. Remove any browser that is not installed.
// Can be overridden per run, e.g.  BROWSERS=edge,firefox npx playwright test ...
// --project=chromium (or --project chromium, several allowed) on the command line also sets the pool, so every
// test is tagged for that project (otherwise the random pick may give it no test -> "No tests found").
// Set here in the main process: the workers inherit process.env and so pick the same browsers.
if (!process.env.BROWSERS) {
  const projects = process.argv.flatMap((a, i, all) =>
    a.startsWith('--project=') ? a.slice('--project='.length).split(',') : a === '--project' && all[i + 1] ? all[i + 1].split(',') : []);
  if (projects.length) process.env.BROWSERS = projects.join(',');
}
const browsers = (process.env.BROWSERS || 'chromium,chrome,edge,firefox,webkit')
  .split(',').map((b) => b.trim()).filter(Boolean);
const browserMode = process.env.BROWSER_MODE || 'random'; // "random" (different every run) or "roundrobin"
fs.mkdirSync(RESULTS_DIR, { recursive: true });

test.describe.configure({ mode: 'parallel' });

// Picks the browser for a user. Your config's projects then run the test in that browser.
// "random" uses RUN_STAMP (set once per run in your config and shared by all workers), so
// every run gives a different mix, but the main process and the workers always agree.
function pickBrowser(user, index) {
  if (browserMode === 'roundrobin') return browsers[index % browsers.length];
  const seed = `${process.env.RUN_STAMP || 'run'}-${user.userId}-${index}`;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return browsers[h % browsers.length];
}

const secs = (ms) => (ms / 1000).toFixed(2);
const clock = (d) => d.toLocaleTimeString('en-GB', { hour12: false });

// Words that mean the report page is an error page (e.g. "Internal Error Code: 500")
const ERROR_PAGE = /internal\s+(server\s+)?error|error\s*code\s*:?\s*500|http\s*(status|error)?\s*:?\s*500/i;

// Describes what the report page contains (URL + text of each frame) - attached to the report
async function describePage(reportPage) {
  const out = [`Page URL: ${reportPage.url()}`];
  for (const f of reportPage.frames()) {
    const text = await f
      .evaluate(() => (document.body ? document.body.innerText : ''))
      .catch(() => '(could not read)');
    out.push('', `Frame: ${f.url()}`, `Text (first 600 chars): ${text.replace(/\s+/g, ' ').trim().slice(0, 600)}`);
  }
  return out.join('\n');
}

// Rejects if a promise takes longer than ms
const withTimeout = (promise, ms, msg) =>
  Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

// Waits until the report is OPEN AND SHOWING DATA, then returns (= process complete) and says why.
// The report can arrive in different ways, so the FIRST of these signals ends the wait:
//   A. the "data is shown" element is visible  (reportReadySelector in the JSON)
//   B. the report FILE (PDF/Excel/...) was received by the popup
//   C. the report was DOWNLOADED (some browsers download it instead of showing it)
//   D. normal web page: content is shown and has stopped changing
// It never waits for the page to "finish loading" in the background.
// Throws (test FAILS) on an HTTP 500 / error page, or if nothing shows within the limit.
async function waitForFullReport(reportPage, serverErrors, signals, label) {
  const limitMs = reportTimeoutSeconds * 1000;
  const start = Date.now();
  const left = () => Math.max(1000, limitMs - (Date.now() - start));

  // Text of the page and of all its frames (the report is often inside a frame)
  const pageTexts = async () =>
    Promise.all(
      reportPage.frames().map((f) =>
        f.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '')
      )
    );

  // Prints a progress line every 10 seconds so you can see what the test is waiting for
  let lastTick = Date.now();
  const tick = (extra = '') => {
    if (Date.now() - lastTick >= 10000) {
      lastTick = Date.now();
      console.log(`  [${label}] still waiting ${secs(Date.now() - start)} sec | ${reportPage.url()} ${extra}`);
    }
  };

  const failIfError = async () => {
    if (serverErrors.length) {
      throw new Error(`Report returned a server error: ${serverErrors[0]}`);
    }
    const m = (await pageTexts()).join('\n').match(ERROR_PAGE);
    if (m) throw new Error(`Report page shows an error: "${m[0]}"`);
  };

  try {
    let lastSig = '';
    let stable = 0;

    while (true) {
      if (Date.now() - start > limitMs) {
        throw new Error(
          reportReadySelector
            ? `timeout - "${reportReadySelector}" never appeared and no report file/download arrived`
            : 'timeout - no report file, download or settled content'
        );
      }
      await failIfError();

      // C. report downloaded
      if (signals.downloads.length) {
        const d = signals.downloads[0];
        const failure = await withTimeout(d.failure(), left(), 'download did not finish');
        if (failure) throw new Error(`Report download failed: ${failure}`);
        return `report file downloaded (${d.suggestedFilename()})`;
      }

      // B. report file (PDF / Excel / ...) received by the popup
      if (signals.files.length) {
        const r = signals.files[0];
        await withTimeout(r.finished(), left(), 'report file did not finish loading');
        return `report file received (${(r.headers()['content-type'] || 'file').split(';')[0]})`;
      }

      // A. the "data is shown" element is visible (page or any frame)
      if (reportReadySelector) {
        for (const f of reportPage.frames()) {
          const visible = await f.locator(reportReadySelector).first().isVisible().catch(() => false);
          if (visible) return `element "${reportReadySelector}" visible`;
        }
        tick(`| waiting for "${reportReadySelector}"`);
      } else {
        // D. no selector: content is shown and has stopped changing (3 checks, 1 sec apart)
        const texts = await pageTexts();
        const len = texts.reduce((n, t) => n + t.trim().length, 0);
        const objects = await Promise.all(
          reportPage.frames().map((f) =>
            f.evaluate(() => document.querySelectorAll('embed, object, canvas, img, svg, table').length).catch(() => 0)
          )
        );
        const sig = `${len}|${objects.reduce((n, c) => n + c, 0)}`;
        const hasContent = len > 0 || objects.some((c) => c > 0);
        stable = hasContent && sig === lastSig ? stable + 1 : 0;
        lastSig = sig;
        if (stable >= 3) return 'page content shown and settled';
        tick(`| content ${sig}, stable ${stable}/3`);
      }

      await reportPage.waitForTimeout(500);
    }
  } catch (e) {
    throw new Error(
      `Report did NOT load correctly (waited ${secs(Date.now() - start)} sec, limit ${reportTimeoutSeconds} sec). ` +
      `Reason: ${e.message.split('\n')[0]} | Page URL: ${reportPage.url()}`
    );
  }
}

users.forEach((user, index) => {
  const browserName = pickBrowser(user, index);

  // The @tag in the title makes your config run this test in that browser's project.
  test(`Monthly attendance report - user ${user.userId} @${browserName}`, async ({ page }, testInfo) => {
    const timings = [];
    const startedAt = new Date();
    let reportPage;
    const serverErrors = [];
    const signals = { downloads: [], files: [] };
    let completedBy = 'not completed';
    let status = 'PASSED';
    const shotPath = () => path.join(RESULTS_DIR, `report-${user.userId}-${status}.png`);

    const timed = async (name, fn) => {
      const t0 = Date.now();
      try {
        return await test.step(name, fn);
      } finally {
        timings.push({ name, ms: Date.now() - t0 });
      }
    };

    try {
      // 1. Login (password is filled only if the user has one in the JSON)
      await timed('1. Login', async () => {
        await page.goto(baseUrl);
        await page.getByRole('textbox', { name: 'Enter User ID' }).fill(user.userId);
        if (user.password) {
          await page.locator('input[type="password"]').fill(String(user.password));
        }
        await page.getByRole('button', { name: 'LOGIN' }).click();
      });

      // 2. Navigation
      await timed('2. Navigate to report form', async () => {
        await page.getByRole('link', { name: 'Bangladesh Eye Hospital &' }).click();
        await page.getByTitle('Main Menu').locator('i').click();
        await page.getByRole('link', { name: 'HR & Payroll' }).click();
        await page.getByRole('link', { name: 'Attendance Information' }).click();
        await page.getByRole('link', { name: 'Reports' }).click();
        await page.getByRole('link', { name: 'Monthly Attendance Info (ALL)' }).click();
      });

      // 3. Fill fields from JSON
      await timed('3. Fill year / month / day', async () => {
        await page.locator('#pdattdetailsumspprompt5').fill(String(user.year));
        await page.locator('#pdattdetailsumspprompt6').fill(String(user.month));
        await page.locator('#pdattdetailsumspprompt7').fill(String(user.day));
      });

      // 4. Click View Report and get popup
      reportPage = await timed('4. Click View Report (popup)', async () => {
        const ctx = page.context();

        // Downloads started by the report popup (some browsers download the report file)
        ctx.on('page', (p) => p.on('download', (dl) => signals.downloads.push(dl)));

        ctx.on('response', (r) => {
          // Record any HTTP 5xx (e.g. 500) returned for a page or for the report URL
          if (r.status() >= 500 &&
              (r.request().resourceType() === 'document' || r.url().startsWith(reportUrl.trim()))) {
            serverErrors.push(`HTTP ${r.status()} ${r.url()}`);
          }
          // Record a report FILE (PDF/Excel/...) opened by the popup, not by the main page
          try {
            const req = r.request();
            if (req.resourceType() === 'document' && req.frame().page() !== page && r.status() < 400) {
              const ct = (r.headers()['content-type'] || '').toLowerCase();
              const cd = (r.headers()['content-disposition'] || '').toLowerCase();
              if (cd.includes('attachment') ||
                  /pdf|excel|spreadsheet|msword|officedocument|octet-stream|csv|zip/.test(ct)) {
                signals.files.push(r);
              }
            }
          } catch {}
        });
        const [popup] = await Promise.all([
          page.waitForEvent('popup'),
          page.locator('#table2-top-btn').getByRole('cell', { name: 'View Report' }).click(),
        ]);
        return popup;
      });

      // 4b. Give the report time to open before it is checked (seconds come from the JSON)
      if (reportOpenWaitSeconds > 0) {
        await timed('4b. Wait for report to open', () =>
          reportPage.waitForTimeout(reportOpenWaitSeconds * 1000));
      }

      // 5. Wait until the report is fully loaded - FAILS the test if it never does
      completedBy = await timed('5. Report load (full data)', () =>
        waitForFullReport(reportPage, serverErrors, signals, `user ${user.userId} ${browserName}`));
    } catch (e) {
      status = 'FAILED';
      throw e;
    } finally {
      // Screenshot as evidence (also on failure)
      try {
        await (reportPage || page).screenshot({ path: shotPath(), fullPage: true, timeout: 15000 });
        await testInfo.attach('screenshot', { path: shotPath(), contentType: 'image/png' });
      } catch {}

      // What the report page showed (URL + text) - helps to pick the right "reportReadySelector"
      if (reportPage) {
        try {
          await testInfo.attach('report-page-info', { body: await describePage(reportPage), contentType: 'text/plain' });
        } catch {}
      }

      // ---- Time summary (always produced, even on failure) ----
      const endedAt = new Date();
      const totalMs = endedAt - startedAt;
      const reportStep = timings.find((t) => t.name.startsWith('5.'));

      const lines = [
        `User:            ${user.userId}`,
        `Browser:         ${testInfo.project.name}`,
        `Status:          ${status}`,
        `Completed by:    ${completedBy}`,
        `Start time:      ${clock(startedAt)}`,
        `End time:        ${clock(endedAt)}`,
        `TOTAL duration:  ${secs(totalMs)} sec`,
        `Report load:     ${reportStep ? secs(reportStep.ms) + ' sec' : 'not reached'}`,
        '',
        'Step durations:',
        ...timings.map((t) => `  ${t.name.padEnd(34)} ${secs(t.ms)} sec`),
      ];
      const summary = lines.join('\n');

      const ann = testInfo.annotations;
      ann.push({ type: 'Browser used', description: testInfo.project.name });
      ann.push({ type: 'Status', description: status });
      ann.push({ type: 'Report completed by', description: completedBy });
      ann.push({ type: 'Start time', description: clock(startedAt) });
      ann.push({ type: 'End time', description: clock(endedAt) });
      ann.push({ type: 'Total duration', description: `${secs(totalMs)} sec` });
      timings.forEach((t) => ann.push({ type: t.name, description: `${secs(t.ms)} sec` }));

      await testInfo.attach('time-summary', { body: summary, contentType: 'text/plain' });
      console.log('\n' + summary + '\n');
    }
  });
});


/*

import { test } from '@playwright/test';
import fs from 'fs';
import path from 'path';

// ---- Everything is read from report_users.json ----
const DATA_FILE = path.join(__dirname, 'report_users.json');
const RESULTS_DIR = path.join(__dirname, 'results');

const {
  baseUrl,
  reportUrl,
  reportReadySelector,                  // optional: element that only appears when report data is shown
  reportTimeoutSeconds,                 // from JSON: test FAILS if the report is not fully loaded within this time
  reportOpenWaitSeconds,                // from JSON: pause after "View Report" is clicked, before the report is checked
  users,
} = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
if (!reportTimeoutSeconds) {
  throw new Error('report_users.json must have "reportTimeoutSeconds", for example: "reportTimeoutSeconds": 300');
}

// ---- Browser choice (not in the JSON) ----
// Pool = the project names in your playwright.config.js. Remove any browser that is not installed.
// Can be overridden per run, e.g.  BROWSERS=edge,firefox npx playwright test ...
const browsers = (process.env.BROWSERS || 'chromium,chrome,edge,firefox,webkit')
  .split(',').map((b) => b.trim()).filter(Boolean);
const browserMode = process.env.BROWSER_MODE || 'random'; // "random" (different every run) or "roundrobin"
fs.mkdirSync(RESULTS_DIR, { recursive: true });

test.describe.configure({ mode: 'parallel' });

// Picks the browser for a user. Your config's projects then run the test in that browser.
// "random" uses RUN_STAMP (set once per run in your config and shared by all workers), so
// every run gives a different mix, but the main process and the workers always agree.
function pickBrowser(user, index) {
  if (browserMode === 'roundrobin') return browsers[index % browsers.length];
  const seed = `${process.env.RUN_STAMP || 'run'}-${user.userId}-${index}`;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return browsers[h % browsers.length];
}

const secs = (ms) => (ms / 1000).toFixed(2);
const clock = (d) => d.toLocaleTimeString('en-GB', { hour12: false });

// Words that mean the report page is an error page (e.g. "Internal Error Code: 500")
const ERROR_PAGE = /internal\s+(server\s+)?error|error\s*code\s*:?\s*500|http\s*(status|error)?\s*:?\s*500/i;

// Waits until the report is fully loaded. Throws (test FAILS) if it shows an error
// (HTTP 500 / internal error page) or takes longer than the limit.
async function waitForFullReport(reportPage, serverErrors) {
  const limitMs = reportTimeoutSeconds * 1000;
  const start = Date.now();
  const left = () => Math.max(1000, limitMs - (Date.now() - start));

  const failIfError = async () => {
    if (serverErrors.length) {
      throw new Error(`Report returned a server error: ${serverErrors[0]}`);
    }
    const text = await reportPage.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    const m = text.match(ERROR_PAGE);
    if (m) throw new Error(`Report page shows an error: "${m[0]}"`);
  };

  try {
    // 1. The popup opens the report URL by itself after "View Report" is clicked
    await reportPage.waitForURL((u) => u.href.startsWith(reportUrl.trim()), { timeout: left() });
    await reportPage.waitForLoadState('load', { timeout: left() });
    await failIfError();

    // 2. All requests finished
    await reportPage.waitForLoadState('networkidle', { timeout: left() });
    await failIfError();

    // 3. Optional: a specific element that proves the data is shown
    if (reportReadySelector) {
      await reportPage.locator(reportReadySelector).first().waitFor({ state: 'visible', timeout: left() });
    }

    // 4. Content must not be blank and must stop changing (3 checks in a row, 1 sec apart)
    let lastSize = -1;
    let stable = 0;
    while (stable < 3) {
      if (Date.now() - start > limitMs) throw new Error('timeout');
      await failIfError();
      const size = await reportPage.evaluate(() => document.documentElement.outerHTML.length);
      const hasContent = await reportPage.evaluate(
        () => document.body && (document.body.innerText.trim().length > 0 ||
              document.querySelectorAll('iframe, img, table, canvas, svg').length > 0)
      );
      stable = hasContent && size === lastSize ? stable + 1 : 0;
      lastSize = size;
      await reportPage.waitForTimeout(1000);
    }
  } catch (e) {
    throw new Error(
      `Report did NOT load correctly (waited ${secs(Date.now() - start)} sec, limit ${reportTimeoutSeconds} sec). ` +
      `Reason: ${e.message.split('\n')[0]}`
    );
  }
}

users.forEach((user, index) => {
  const browserName = pickBrowser(user, index);

  // The @tag in the title makes your config run this test in that browser's project.
  test(`Monthly attendance report - user ${user.userId} @${browserName}`, async ({ page }, testInfo) => {
    const timings = [];
    const startedAt = new Date();
    let reportPage;
    const serverErrors = [];
    let status = 'PASSED';
    const shotPath = () => path.join(RESULTS_DIR, `report-${user.userId}-${status}.png`);

    const timed = async (name, fn) => {
      const t0 = Date.now();
      try {
        return await test.step(name, fn);
      } finally {
        timings.push({ name, ms: Date.now() - t0 });
      }
    };

    try {
      // 1. Login (password is filled only if the user has one in the JSON)
      await timed('1. Login', async () => {
        await page.goto(baseUrl);
        await page.getByRole('textbox', { name: 'Enter User ID' }).fill(user.userId);
        if (user.password) {
          await page.locator('input[type="password"]').fill(String(user.password));
        }
        await page.getByRole('button', { name: 'LOGIN' }).click();
      });

      // 2. Navigation
      await timed('2. Navigate to report form', async () => {
        await page.getByRole('link', { name: 'Bangladesh Eye Hospital &' }).click();
        await page.getByTitle('Main Menu').locator('i').click();
        await page.getByRole('link', { name: 'HR & Payroll' }).click();
        await page.getByRole('link', { name: 'Attendance Information' }).click();
        await page.getByRole('link', { name: 'Reports' }).click();
        await page.getByRole('link', { name: 'Monthly Attendance Info (ALL)' }).click();
      });

      // 3. Fill fields from JSON
      await timed('3. Fill year / month / day', async () => {
        await page.locator('#pdattdetailsumspprompt5').fill(String(user.year));
        await page.locator('#pdattdetailsumspprompt6').fill(String(user.month));
        await page.locator('#pdattdetailsumspprompt7').fill(String(user.day));
      });

      // 4. Click View Report and get popup
      reportPage = await timed('4. Click View Report (popup)', async () => {
        // Record any HTTP 5xx (e.g. 500) returned for a page or for the report URL
        page.context().on('response', (r) => {
          if (r.status() >= 500 &&
              (r.request().resourceType() === 'document' || r.url().startsWith(reportUrl.trim()))) {
            serverErrors.push(`HTTP ${r.status()} ${r.url()}`);
          }
        });
        const [popup] = await Promise.all([
          page.waitForEvent('popup'),
          page.locator('#table2-top-btn').getByRole('cell', { name: 'View Report' }).click(),
        ]);
        return popup;
      });

      // 4b. Give the report time to open before it is checked (seconds come from the JSON)
      if (reportOpenWaitSeconds > 0) {
        await timed('4b. Wait for report to open', () =>
          reportPage.waitForTimeout(reportOpenWaitSeconds * 1000));
      }

      // 5. Wait until the report is fully loaded - FAILS the test if it never does
      await timed('5. Report load (full data)', () => waitForFullReport(reportPage, serverErrors));
    } catch (e) {
      status = 'FAILED';
      throw e;
    } finally {
      // Screenshot as evidence (also on failure)
      try {
        await (reportPage || page).screenshot({ path: shotPath(), fullPage: true });
        await testInfo.attach('screenshot', { path: shotPath(), contentType: 'image/png' });
      } catch {}

      // ---- Time summary (always produced, even on failure) ----
      const endedAt = new Date();
      const totalMs = endedAt - startedAt;
      const reportStep = timings.find((t) => t.name.startsWith('5.'));

      const lines = [
        `User:            ${user.userId}`,
        `Browser:         ${testInfo.project.name}`,
        `Status:          ${status}`,
        `Start time:      ${clock(startedAt)}`,
        `End time:        ${clock(endedAt)}`,
        `TOTAL duration:  ${secs(totalMs)} sec`,
        `Report load:     ${reportStep ? secs(reportStep.ms) + ' sec' : 'not reached'}`,
        '',
        'Step durations:',
        ...timings.map((t) => `  ${t.name.padEnd(34)} ${secs(t.ms)} sec`),
      ];
      const summary = lines.join('\n');

      const ann = testInfo.annotations;
      ann.push({ type: 'Browser used', description: testInfo.project.name });
      ann.push({ type: 'Status', description: status });
      ann.push({ type: 'Start time', description: clock(startedAt) });
      ann.push({ type: 'End time', description: clock(endedAt) });
      ann.push({ type: 'Total duration', description: `${secs(totalMs)} sec` });
      timings.forEach((t) => ann.push({ type: t.name, description: `${secs(t.ms)} sec` }));

      await testInfo.attach('time-summary', { body: summary, contentType: 'text/plain' });
      console.log('\n' + summary + '\n');
    }
  });
});

*/