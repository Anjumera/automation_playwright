
import { test } from '@playwright/test';
import fs from 'fs';
import path from 'path';

// ---- Everything is read from stock_users.json ----
const DATA_FILE = path.join(__dirname, 'stock_users.json');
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
  throw new Error('stock_users.json must have "reportTimeoutSeconds", for example: "reportTimeoutSeconds": 300');
}

// ---- Browser choice (not in the JSON) ----
// Pool = project names from your playwright.config.js. Now Chromium only.
// To use more: 'chromium,edge,firefox'  (or set BROWSERS=chromium,edge at run time).
// Can be overridden per run, e.g.  BROWSERS=edge,firefox npx playwright test ...
const browsers = (process.env.BROWSERS || 'chromium')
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

// Lists the inputs, "Store" cells and the end of the page text of the page and each frame (for diagnosing)
async function debugForm(page) {
  const out = [`Page URL: ${page.url()}`];
  for (const f of page.frames()) {
    out.push('', `Frame: ${f.url()}`);
    const info = await f
      .evaluate(() => {
        const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
        const inputs = [...document.querySelectorAll('input, select, textarea')].map(
          (e) => `${e.tagName.toLowerCase()} id="${e.id}" name="${e.name}" placeholder="${e.placeholder || ''}" visible=${vis(e)}`
        );
        const cells = [...document.querySelectorAll('td, th')]
          .map((e) => e.innerText.trim().replace(/\s+/g, ' '))
          .filter((t) => /store/i.test(t) && t.length < 80);
        const links = [...document.querySelectorAll('a')]
          .filter(vis)
          .map((a) => a.innerText.trim().replace(/\s+/g, ' '))
          .filter(Boolean);
        const text = document.body ? document.body.innerText.replace(/\s+/g, ' ').trim() : '';
        return { inputs: inputs.slice(0, 40), cells: cells.slice(0, 15), links: links.slice(-40), tail: text.slice(-1200) };
      })
      .catch(() => null);
    if (!info) { out.push('(could not read this frame)'); continue; }
    out.push(`Inputs (${info.inputs.length}):`, ...info.inputs.map((i) => '  ' + i));
    out.push(`Cells containing "Store": ${JSON.stringify(info.cells)}`);
    out.push(`Visible links (last 40): ${JSON.stringify(info.links)}`);
    out.push(`End of page text: ${info.tail}`);
  }
  return out.join('\n');
}

// After the report FILE has arrived, the browser still needs time to DRAW it on screen.
// This watches the popup (a screenshot every second) and returns when the picture has settled,
// so the test does not close before the data is visible. It never fails the test.
const VISIBLE_CHECK_LIMIT_MS = 60000;
async function waitUntilVisible(reportPage) {
  const start = Date.now();
  let first = null;
  let last = null;
  let same = 0;
  let changed = false;
  while (Date.now() - start < VISIBLE_CHECK_LIMIT_MS) {
    let shot;
    try {
      shot = await reportPage.screenshot({ timeout: 10000 });
    } catch {
      return 'could not check (screenshot failed)';
    }
    if (!first) first = shot;
    else if (!shot.equals(first)) changed = true;
    same = last && shot.equals(last) ? same + 1 : 0;
    last = shot;
    const elapsed = Date.now() - start;
    // settled = 3 identical pictures in a row, after the picture changed at least once (or after 8 sec)
    if (same >= 3 && (changed || elapsed >= 8000)) {
      return `visible on screen ${secs(elapsed)} sec after the file arrived`;
    }
    await reportPage.waitForTimeout(1000);
  }
  return 'not confirmed (the screen kept changing)';
}

// Normal click; if the element is outside the visible area (e.g. a long side menu), click it through the page
async function safeClick(locator) {
  try {
    await locator.click({ timeout: 10000 });
  } catch {
    console.log('  (menu item was outside the screen, clicked it through the page)');
    await locator.dispatchEvent('click');
  }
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
  test(`Current Product Stock report - user ${user.userId} store ${user.store} @${browserName}`, async ({ page }, testInfo) => {
    const timings = [];
    const startedAt = new Date();
    let reportPage;
    const serverErrors = [];
    const signals = { downloads: [], files: [] };
    let completedBy = 'not completed';
    let visibleInfo = 'not checked';
    let formFrame = page.mainFrame(); // the page/frame that holds the report form
    let status = 'PASSED';
    const shotPath = () => path.join(RESULTS_DIR, `stock-${user.userId}-${user.store}-${status}.png`);

    const timed = async (name, fn) => {
      const t0 = Date.now();
      try {
        return await test.step(name, fn);
      } finally {
        timings.push({ name, ms: Date.now() - t0 });
      }
    };

    try {
      // Bigger screen so long side menus fit in view
      await page.setViewportSize({ width: 1920, height: 1080 });

      // 1. Login (password is filled only if the user has one in the JSON)
      await timed('1. Login', async () => {
        await page.goto(baseUrl);
        await page.getByRole('textbox', { name: 'Enter User ID' }).fill(user.userId);
        if (user.password) {
          await page.getByRole('textbox', { name: 'Enter Password' }).fill(String(user.password));
        }
        await page.getByRole('button', { name: 'LOGIN' }).click();
      });

      // 2. Navigation
      await timed('2. Navigate to report form', async () => {
        await page.getByRole('link', { name: 'Bangladesh Eye Hospital &' }).click();
        await page.getByTitle('Main Menu').locator('i').click();
        await safeClick(page.getByRole('link', { name: 'Inventory' }).first());
        await safeClick(page.getByRole('link', { name: 'Reports' }).first());
        await safeClick(page.getByRole('link', { name: 'Current Product Stock' }).first());
      });

      // 3. Select the store from the JSON
      await timed('3. Select store', async () => {
        const store = String(user.store);
        const deadline = Date.now() + 60000;
        let box = null;

        // The form may be inside a frame, so look in the page and in all its frames.
        // 1st: the exact "Store" cell from your recording. 2nd: any cell that contains the word Store.
        const candidates = (f) => [
          f.getByRole('cell', { name: /^\s*Store\s*$/ }).getByPlaceholder('Search...').first(),
          f.locator('td, th').filter({ hasText: /store/i }).locator('input[placeholder="Search..."]').first(),
        ];
        while (!box) {
          for (const f of page.frames()) {
            for (const cand of candidates(f)) {
              if (await cand.isVisible().catch(() => false)) {
                box = cand;
                formFrame = f;
                break;
              }
            }
            if (box) break;
          }
          if (!box) {
            if (Date.now() > deadline) {
              await testInfo
                .attach('store-step-debug', { body: await debugForm(page), contentType: 'text/plain' })
                .catch(() => {});
              throw new Error(
                `Store search box not found for store "${store}" (looked in the page and all frames). ` +
                  'See the "store-step-debug" attachment.'
              );
            }
            await page.waitForTimeout(500);
          }
        }
        // Type like a person (key presses): the store list may filter on key events, not on fill()
        await box.click();
        await box.fill('');
        await box.pressSequentially(store, { delay: 80 });

        const exactLink = formFrame.getByRole('link', { name: store, exact: true }).first();
        const looseLink = formFrame.getByRole('link', { name: store }).first();
        const pickStore = async (ms) => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            for (const l of [exactLink, looseLink]) {
              if (await l.isVisible().catch(() => false)) {
                await l.click();
                return true;
              }
            }
            await page.waitForTimeout(300);
          }
          return false;
        };

        let picked = await pickStore(15000);
        if (!picked) {
          // Second try: typing no longer opens the list, so click the magnifier next to the box
          // and pick the store in the search pop-up that opens
          const id = await box.getAttribute('id');
          await formFrame.locator(`#${id} + .input-search i, #${id} ~ * i.fa-search`).first().click();
          const modal = formFrame.locator(`#searchonclickmodal${id}`);
          const modalLink = modal.getByRole('link', { name: store, exact: true }).first();
          picked = await modalLink
            .waitFor({ state: 'visible', timeout: 30000 })
            .then(() => modalLink.click())
            .then(() => true)
            .catch(() => false);
          if (picked) await modal.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
        }
        if (!picked) {
          // Third try: set the value in one go and fire the key event the list may be waiting for
          await box.fill(store);
          await box.dispatchEvent('keyup');
          picked = await pickStore(30000);
        }
        if (!picked) {
          await testInfo
            .attach('store-step-debug', { body: await debugForm(page), contentType: 'text/plain' })
            .catch(() => {});
          throw new Error(
            `Store "${store}" was typed but no matching link appeared in the list. See the "store-step-debug" attachment.`
          );
        }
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
          formFrame.getByRole('button', { name: 'View Report' }).click(),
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

      // 5b. The file has arrived; wait until the report is actually DRAWN on screen (data visible)
      if (signals.files.length) {
        visibleInfo = await timed('5b. Wait until report is visible on screen', () =>
          waitUntilVisible(reportPage));
      } else {
        visibleInfo = 'n/a (report was downloaded, not shown)';
      }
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
      {
        try {
          await testInfo.attach('report-page-info', { body: await describePage(reportPage || page), contentType: 'text/plain' });
        } catch {}
      }

      // ---- Time summary (always produced, even on failure) ----
      const endedAt = new Date();
      const totalMs = endedAt - startedAt;
      const reportStep = timings.find((t) => t.name.startsWith('5.'));

      const lines = [
        `User:            ${user.userId}`,
        `Store:           ${user.store}`,
        `Browser:         ${testInfo.project.name}`,
        `Status:          ${status}`,
        `Completed by:    ${completedBy}`,
        `Report visible:  ${visibleInfo}`,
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
      ann.push({ type: 'Store', description: String(user.store) });
      ann.push({ type: 'Status', description: status });
      ann.push({ type: 'Report completed by', description: completedBy });
      ann.push({ type: 'Report visible', description: visibleInfo });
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

// ---- Everything is read from stock_users.json ----
const DATA_FILE = path.join(__dirname, 'stock_users.json');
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
  throw new Error('stock_users.json must have "reportTimeoutSeconds", for example: "reportTimeoutSeconds": 300');
}

// ---- Browser choice (not in the JSON) ----
// Pool = project names from your playwright.config.js. Now Chromium only.
// To use more: 'chromium,edge,firefox'  (or set BROWSERS=chromium,edge at run time).
// Can be overridden per run, e.g.  BROWSERS=edge,firefox npx playwright test ...
const browsers = (process.env.BROWSERS || 'chromium')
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

// Lists the inputs, "Store" cells and the end of the page text of the page and each frame (for diagnosing)
async function debugForm(page) {
  const out = [`Page URL: ${page.url()}`];
  for (const f of page.frames()) {
    out.push('', `Frame: ${f.url()}`);
    const info = await f
      .evaluate(() => {
        const vis = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
        const inputs = [...document.querySelectorAll('input, select, textarea')].map(
          (e) => `${e.tagName.toLowerCase()} id="${e.id}" name="${e.name}" placeholder="${e.placeholder || ''}" visible=${vis(e)}`
        );
        const cells = [...document.querySelectorAll('td, th')]
          .map((e) => e.innerText.trim().replace(/\s+/g, ' '))
          .filter((t) => /store/i.test(t) && t.length < 80);
        const links = [...document.querySelectorAll('a')]
          .filter(vis)
          .map((a) => a.innerText.trim().replace(/\s+/g, ' '))
          .filter(Boolean);
        const text = document.body ? document.body.innerText.replace(/\s+/g, ' ').trim() : '';
        return { inputs: inputs.slice(0, 40), cells: cells.slice(0, 15), links: links.slice(-40), tail: text.slice(-1200) };
      })
      .catch(() => null);
    if (!info) { out.push('(could not read this frame)'); continue; }
    out.push(`Inputs (${info.inputs.length}):`, ...info.inputs.map((i) => '  ' + i));
    out.push(`Cells containing "Store": ${JSON.stringify(info.cells)}`);
    out.push(`Visible links (last 40): ${JSON.stringify(info.links)}`);
    out.push(`End of page text: ${info.tail}`);
  }
  return out.join('\n');
}

// Normal click; if the element is outside the visible area (e.g. a long side menu), click it through the page
async function safeClick(locator) {
  try {
    await locator.click({ timeout: 10000 });
  } catch {
    console.log('  (menu item was outside the screen, clicked it through the page)');
    await locator.dispatchEvent('click');
  }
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
  test(`Current Product Stock report - user ${user.userId} store ${user.store} @${browserName}`, async ({ page }, testInfo) => {
    const timings = [];
    const startedAt = new Date();
    let reportPage;
    const serverErrors = [];
    const signals = { downloads: [], files: [] };
    let completedBy = 'not completed';
    let formFrame = page.mainFrame(); // the page/frame that holds the report form
    let status = 'PASSED';
    const shotPath = () => path.join(RESULTS_DIR, `stock-${user.userId}-${user.store}-${status}.png`);

    const timed = async (name, fn) => {
      const t0 = Date.now();
      try {
        return await test.step(name, fn);
      } finally {
        timings.push({ name, ms: Date.now() - t0 });
      }
    };

    try {
      // Bigger screen so long side menus fit in view
      await page.setViewportSize({ width: 1920, height: 1080 });

      // 1. Login (password is filled only if the user has one in the JSON)
      await timed('1. Login', async () => {
        await page.goto(baseUrl);
        await page.getByRole('textbox', { name: 'Enter User ID' }).fill(user.userId);
        if (user.password) {
          await page.getByRole('textbox', { name: 'Enter Password' }).fill(String(user.password));
        }
        await page.getByRole('button', { name: 'LOGIN' }).click();
      });

      // 2. Navigation
      await timed('2. Navigate to report form', async () => {
        await page.getByRole('link', { name: 'Bangladesh Eye Hospital &' }).click();
        await page.getByTitle('Main Menu').locator('i').click();
        await safeClick(page.getByRole('link', { name: 'Inventory' }).first());
        await safeClick(page.getByRole('link', { name: 'Reports' }).first());
        await safeClick(page.getByRole('link', { name: 'Current Product Stock' }).first());
      });

      // 3. Select the store from the JSON
      await timed('3. Select store', async () => {
        const store = String(user.store);
        const deadline = Date.now() + 60000;
        let box = null;

        // The form may be inside a frame, so look in the page and in all its frames.
        // 1st: the exact "Store" cell from your recording. 2nd: any cell that contains the word Store.
        const candidates = (f) => [
          f.getByRole('cell', { name: /^\s*Store\s*$/ }).getByPlaceholder('Search...').first(),
          f.locator('td, th').filter({ hasText: /store/i }).locator('input[placeholder="Search..."]').first(),
        ];
        while (!box) {
          for (const f of page.frames()) {
            for (const cand of candidates(f)) {
              if (await cand.isVisible().catch(() => false)) {
                box = cand;
                formFrame = f;
                break;
              }
            }
            if (box) break;
          }
          if (!box) {
            if (Date.now() > deadline) {
              await testInfo
                .attach('store-step-debug', { body: await debugForm(page), contentType: 'text/plain' })
                .catch(() => {});
              throw new Error(
                `Store search box not found for store "${store}" (looked in the page and all frames). ` +
                  'See the "store-step-debug" attachment.'
              );
            }
            await page.waitForTimeout(500);
          }
        }
        // Type like a person (key presses): the store list may filter on key events, not on fill()
        await box.click();
        await box.fill('');
        await box.pressSequentially(store, { delay: 80 });

        const exactLink = formFrame.getByRole('link', { name: store, exact: true }).first();
        const looseLink = formFrame.getByRole('link', { name: store }).first();
        const pickStore = async (ms) => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            for (const l of [exactLink, looseLink]) {
              if (await l.isVisible().catch(() => false)) {
                await l.click();
                return true;
              }
            }
            await page.waitForTimeout(300);
          }
          return false;
        };

        let picked = await pickStore(15000);
        if (!picked) {
          // Second try: set the value in one go and fire the key event the list may be waiting for
          await box.fill(store);
          await box.dispatchEvent('keyup');
          picked = await pickStore(30000);
        }
        if (!picked) {
          await testInfo
            .attach('store-step-debug', { body: await debugForm(page), contentType: 'text/plain' })
            .catch(() => {});
          throw new Error(
            `Store "${store}" was typed but no matching link appeared in the list. See the "store-step-debug" attachment.`
          );
        }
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
          formFrame.getByRole('button', { name: 'View Report' }).click(),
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
      {
        try {
          await testInfo.attach('report-page-info', { body: await describePage(reportPage || page), contentType: 'text/plain' });
        } catch {}
      }

      // ---- Time summary (always produced, even on failure) ----
      const endedAt = new Date();
      const totalMs = endedAt - startedAt;
      const reportStep = timings.find((t) => t.name.startsWith('5.'));

      const lines = [
        `User:            ${user.userId}`,
        `Store:           ${user.store}`,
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
      ann.push({ type: 'Store', description: String(user.store) });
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

*/