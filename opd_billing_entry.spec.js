
/// BEH mail 1st & 2nd



// OPD Bill Entry (Billing -> Bill Entry, screen=oppos) - opd_billing_entry.json, one test per counter (test case).
// Concurrency check from the BEH mail: every counter is made ready (patient, doctor, item, qty chosen), then all
// counters click Add at the SAME moment. After Add and after Bill Generate each counter records its DO number and the
// patient on screen, then the counters are compared. Flagged (with screenshots in the HTML report):
//   - the same DO number on more than one counter
//   - a counter showing a patient other than the one it selected
//   - the item line not appearing in the counter's own bill after Add
// The Print Bill report is not opened (commented out below).
//
// Run with one worker per counter so all of them can click Add together:
//   PowerShell:  npx playwright test BEH_automation/opd_billing_entry.spec.js --project=chromium --workers=8
// Items in the JSON: "code" filled = fixed item, "code": "" = random pick from the suggestion list.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

// Data file: looked up in the tests folder, then the project root. First one found is used.
const DATA_FILES = ['opd_billing_entry.json'];
const dataPath = DATA_FILES.flatMap((f) => [path.join(__dirname, f), path.join(process.cwd(), f)]).find((p) => fs.existsSync(p));
if (!dataPath) throw new Error(`${DATA_FILES.join(' / ')} not found (tests folder or project root)`);
const data = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));

// Login URL is read from the JSON ("baseUrl"; "url" also accepted)
const BASE_URL = data.baseUrl || data.url;
if (!BASE_URL) throw new Error(`"baseUrl" is missing in the JSON file that was loaded: ${dataPath}`);
const testCases = data.testCases;

// Browsers are chosen from the command line:
//   PowerShell:  $env:BROWSERS="chrome,edge"; npx playwright test BEH_automation/opd_billing_entry.spec.js --headed --workers=8
// Default is "chromium" so the test title gets @chromium and matches --project=chromium
const BROWSERS = (process.env.BROWSERS || 'chromium')
  .split(',')
  .map((b) => b.trim().toLowerCase())
  .filter(Boolean);

const CASH_PAID = process.env.CASH_PAID || '1100000';
// Item with an EMPTY code -> type this text in the Charge Code box and pick a random suggestion
const RANDOM_SEARCH = process.env.RANDOM_SEARCH || '100';
// How long a ready counter waits for the others before clicking Add anyway / for the others' results
const SYNC_TIMEOUT = Number(process.env.SYNC_TIMEOUT || 5 * 60 * 1000);
// All counters click Add this long after the last one became ready
const RELEASE_DELAY = 2000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pick one random visible suggestion from the open dropdown / modal list. Returns its text.
async function selectRandomVisibleOption(page) {
  const results = page.locator('.autocomplete-suggestions a:visible, .dropdown-menu a:visible, .modal-content td a:visible');
  await results.first().waitFor({ state: 'visible', timeout: 15000 });
  const count = await results.count();
  if (!count) throw new Error('No visible charge code suggestions found.');
  const chosen = results.nth(Math.floor(Math.random() * count));
  const text = (await chosen.innerText()).trim();
  await chosen.scrollIntoViewIfNeeded();
  await chosen.click({ force: true });
  console.log(`Charge code: ${count} found | randomly selected ${text}`);
  return text;
}

// Slow login page: retry up to 3 times and wait for the login box instead of the full page load
async function gotoWithRetry(page, url) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'commit', timeout: 40000 });
      await page.getByRole('textbox', { name: 'Enter User ID' }).waitFor({ state: 'visible', timeout: 40000 });
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      await page.waitForTimeout(5000 * attempt); // wait a little longer after each failed try
    }
  }
}

// ---- Sharing between the counters (each runs in its own worker process): small JSON files in this run's results folder
function syncDir(testInfo) {
  const dir = path.join(testInfo.project.outputDir, 'opd-sync');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function writeJson(file, obj) {
  if (fs.existsSync(file)) return;
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(obj));
  fs.renameSync(`${file}.tmp`, file);
}
function readAll(dir, prefix) {
  return fs.readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
    .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8')); } catch { return null; } })
    .filter(Boolean);
}
async function waitForAll(dir, prefix, expected) {
  const end = Date.now() + SYNC_TIMEOUT;
  while (Date.now() < end) {
    const all = readAll(dir, prefix);
    if (all.length >= expected) return all;
    await sleep(250);
  }
  return readAll(dir, prefix);
}

// What this worker's counter has recorded so far (written for the others if the test fails half way)
let current = null;

test.describe.configure({ mode: 'parallel' });

test.afterEach(async ({}, testInfo) => {
  if (!current) return;
  // a counter that failed before Add / before the end must not keep the others waiting
  writeJson(path.join(current.dir, `ready-${current.result.counter}.json`), { counter: current.result.counter, at: Date.now(), dead: true });
  writeJson(path.join(current.dir, `result-${current.result.counter}.json`), {
    ...current.result,
    failed: testInfo.status !== testInfo.expectedStatus ? String(testInfo.error && testInfo.error.message || 'test failed').split('\n')[0] : '',
  });
  current = null;
});

for (const [index, tc] of testCases.entries()) {
  const browser = BROWSERS[index % BROWSERS.length];
  const counter = index + 1;

  test(`OPD Bill Entry - Counter ${counter} - ${tc.name} @${browser}`, async ({ page }, testInfo) => {
    test.setTimeout(20 * 60 * 1000); // longer: login retries and waiting for the other counters use part of it

    const patientId = String(tc.patient.id);
    const doctorId = String(tc.doctor.id);
    // Items: FIXED from JSON ("items": [{code, qty}]) or RANDOM when the code is empty / no items
    // (a single "chargeCode" + "qty" on the test case also works)
    const items = tc.items && tc.items.length
      ? tc.items
      : tc.chargeCode
        ? [{ code: tc.chargeCode, qty: tc.qty }]
        : Array.from({ length: tc.chargeItems || 1 }, () => ({})); // no items -> random

    // ZAB pages load slowly when many users run at once: give each ZAB step up to 60 s
    const ZAB = { timeout: 60000 };

    // counters that run together: all of them when there is one worker per counter
    const expected = Math.min(testCases.length, testInfo.config.workers);
    if (testInfo.config.workers < testCases.length) {
      console.log(`Counter ${counter}: only ${testInfo.config.workers} workers for ${testCases.length} counters - ` +
        `not all counters can click Add together (use --workers=${testCases.length})`);
    }
    const dir = syncDir(testInfo);
    const result = {
      counter, patient: patientId, item: '', doAfterAdd: '', patientAfterAdd: '', lineShown: null, addMs: null,
      clickOffsetMs: null, doAfterGenerate: '', patientAfterGenerate: '', generateError: '',
    };
    current = { dir, result };

    // 1. Login
    await gotoWithRetry(page, BASE_URL);
    await page.getByRole('textbox', { name: 'Enter User ID' }).fill(tc.user.id, ZAB);
    await page.getByRole('textbox', { name: 'Enter Password' }).fill(tc.user.password, ZAB);
    await page.getByRole('button', { name: 'LOGIN' }).click(ZAB);

    // 2-3. Hospital -> Main Menu -> Billing -> Bill Entry
    await page.getByRole('link', { name: /Bangladesh Eye Hospital/ }).click(ZAB);
    await page.getByTitle('Main Menu').locator('i').click(ZAB);
    await page.getByRole('link', { name: /Billing/ }).first().click(ZAB);
    // "Bill Entry" must NOT match "Bill Entry2": the name has to end right after "Entry"
    await page.getByRole('link', { name: /Bill Entry\s*$/ }).click(ZAB);

    // 4. Patient
    const patientInput = page.locator('#xpatient');
    await patientInput.waitFor({ state: 'visible', timeout: 60000 });
    await patientInput.click();
    await patientInput.fill(patientId);
    const patientLink = page.getByRole('link', { name: patientId }).first();
    if (await patientLink.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false)) {
      await patientLink.click();
    } else {
      await patientInput.click();
    }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

    // 5. Doctor
    const doctorInput = page.locator('#xdoctor');
    await doctorInput.waitFor({ state: 'visible', timeout: 15000 });
    await doctorInput.click();
    await doctorInput.fill(doctorId);
    const doctorLink = page.getByRole('link', { name: doctorId }).first();
    if (await doctorLink.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)) {
      await doctorLink.click();
    } else {
      await doctorInput.click();
    }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

    // 6-8. For each item: charge code (fixed or random) -> qty -> Add
    //      The FIRST Add is the concurrency test: it is clicked by all counters at the same moment.
    const doInput = page.locator('#xdornum');
    const addBtn = page.getByRole('button', { name: /^[^A-Za-z]*Add\s*$/ }).first();
    for (const [i, item] of items.entries()) {
      const chargeInput = page.locator('#xitem');
      await chargeInput.waitFor({ state: 'visible', timeout: 15000 });
      await chargeInput.click();

      let code;
      if (item.code) {
        code = String(item.code);
        console.log(`Charge code: fixed ${code}`);
        await chargeInput.fill(code);
        await chargeInput.click();
      } else {
        // fill() does not fire the autocomplete: type key by key; no list -> open it with the search icon next to the box
        await chargeInput.fill('');
        await chargeInput.pressSequentially(RANDOM_SEARCH, { delay: 150 });
        const suggestions = page.locator('.autocomplete-suggestions a:visible, .dropdown-menu a:visible, .modal-content td a:visible');
        if (!(await suggestions.first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false))) {
          await chargeInput.locator('xpath=following-sibling::*[1]').click();
        }
        code = await selectRandomVisibleOption(page);
      }

      if (item.qty) {
        const qtyInput = page.locator('#xqtyord');
        await qtyInput.waitFor({ state: 'visible', timeout: 15000 });
        await qtyInput.click();
        await qtyInput.fill(String(item.qty));
      }
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

      if (i > 0) {
        await addBtn.click();
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
        continue;
      }

      // 7a. Only Add is left: tell the others this counter is ready, wait for all of them, then click Add together
      result.item = code;
      await addBtn.waitFor({ state: 'visible', timeout: 60000 });
      writeJson(path.join(dir, `ready-${counter}.json`), { counter, at: Date.now() });
      console.log(`Counter ${counter} (patient ${patientId}): ready, waiting for the other counters`);
      const ready = await waitForAll(dir, 'ready-', expected);
      const release = Math.max(...ready.map((r) => r.at)) + RELEASE_DELAY;
      while (Date.now() < release) await sleep(Math.max(1, Math.min(50, release - Date.now())));
      const clickAt = Date.now();
      result.clickOffsetMs = clickAt - release;
      console.log(`Counter ${counter}: ${ready.filter((r) => !r.dead).length}/${expected} counters ready -> Add clicked`);
      await addBtn.click();

      // 7b. Right after Add: DO number, patient on screen, did the item line appear in this counter's bill
      await expect(doInput).toHaveValue(/^\s*DO/i, { timeout: 60000 }).catch(() => {});
      result.addMs = Date.now() - clickAt;
      const line = page.locator('#posdetailListTable tbody tr').filter({ hasText: code }).first();
      result.lineShown = await line.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false);
      result.doAfterAdd = (await doInput.inputValue().catch(() => '')).trim();
      result.patientAfterAdd = (await patientInput.inputValue().catch(() => '')).trim();
      console.log(`Counter ${counter}: after Add DO ${result.doAfterAdd || '-'} | patient on screen ${result.patientAfterAdd || '-'} ` +
        `(selected ${patientId}) | line shown ${result.lineShown ? 'yes' : 'NO'} | Add took ${result.addMs} ms`);
      await testInfo.attach(`After Add - Counter ${counter} - patient ${patientId}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: 'image/png',
      });
    }

    // 9. Submit bill: fixed paid amount -> Bill Generate
    const paid = page.locator('#xpaid');
    await paid.waitFor({ state: 'visible', timeout: 15000 });
    await paid.fill(CASH_PAID);
    await page.getByRole('button', { name: /Bill Generate/ }).click();

    // 10. DO number and patient after Bill Generate + screenshot, attached to the HTML report
    await expect(doInput).toHaveValue(/^\s*DO/i, { timeout: 120000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    if (await page.getByRole('heading', { name: /HTTP Status 500/ }).isVisible().catch(() => false)) {
      result.generateError = 'HTTP 500 from the server on Bill Generate';
    }
    result.doAfterGenerate = (await doInput.inputValue().catch(() => '')).trim();
    result.patientAfterGenerate = (await patientInput.inputValue().catch(() => '')).trim();
    console.log(`DO number: ${result.doAfterGenerate || '-'} for patient ${patientId} (Counter ${counter})` +
      `${result.generateError ? ` - ${result.generateError}` : ''}`);
    testInfo.annotations.push({ type: 'DO number', description: `${result.doAfterGenerate || '-'} for patient ${patientId}` });
    await testInfo.attach(`After Bill Generate - Counter ${counter} - patient ${patientId}`, {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });

    // Print Bill report: not needed - turned off
    // // 11. Print Bill -> the bill report opens in a new tab/window (or inside the same page): screenshot it
    // const printBtn = page.getByRole('button', { name: /Print\s*Bill/i })
    //   .or(page.getByRole('link', { name: /Print\s*Bill/i }))
    //   .first();
    // await printBtn.waitFor({ state: 'visible', timeout: 60000 });
    // const reportPromise = page.context().waitForEvent('page', { timeout: 30000 }).catch(() => null);
    // await printBtn.click();
    // const report = await reportPromise;
    // if (report) {
    //   await report.waitForLoadState('load', { timeout: 60000 }).catch(() => {});
    //   console.log(`Print Bill: report opened in a new tab ${report.url()}`);
    //   await testInfo.attach('Bill Report', { body: await report.screenshot({ fullPage: true }), contentType: 'image/png' });
    // } else {
    //   // no new tab: the report is shown in the same page (modal / iframe)
    //   await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    //   console.log('Print Bill: no new tab, report shown in the same page');
    //   await testInfo.attach('Bill Report', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    // }
    //
    // // 12. Bill Entry button on the report -> back to the billing screen = process complete
    // const reportPage = report || page;
    // // the report's own button <a class="btn btn-primary" href="login?screen=oppos&command=Show&xdornum=DO--...">Bill Entry</a>,
    // // NOT the hidden sidebar menu link "Bill Entry"
    // await reportPage.locator('a.btn.btn-primary[href*="screen=oppos"][href*="xdornum="]')
    //   .filter({ hasText: /Bill\s*Entry/i })
    //   .first()
    //   .click(ZAB);
    // await expect(reportPage.locator('#xpatient'), 'Billing screen did not open again after Bill Entry').toBeVisible(ZAB);

    // 13. Compare all counters: same DO on more than one counter / other patient on screen / line not shown
    writeJson(path.join(dir, `result-${counter}.json`), result);
    current = null;
    const all = (await waitForAll(dir, 'result-', expected)).sort((a, b) => a.counter - b.counter);
    const sameDo = (r, key) => r[key]
      ? all.filter((o) => o.counter !== r.counter && o[key] === r[key]).map((o) => `Counter ${o.counter} (patient ${o.patient})`)
      : [];
    const issuesOf = (r) => {
      const issues = [];
      if (r.failed) issues.push(`test failed: ${r.failed}`);
      if (r.lineShown === false) issues.push('item line did not appear after Add');
      if (r.patientAfterAdd && r.patientAfterAdd !== r.patient) issues.push(`screen showed patient ${r.patientAfterAdd} after Add`);
      const dupAdd = sameDo(r, 'doAfterAdd');
      if (dupAdd.length) issues.push(`DO ${r.doAfterAdd} after Add also on ${dupAdd.join(', ')}`);
      if (r.generateError) issues.push(r.generateError);
      if (r.patientAfterGenerate && r.patientAfterGenerate !== r.patient) issues.push(`screen showed patient ${r.patientAfterGenerate} after Bill Generate`);
      const dupGen = sameDo(r, 'doAfterGenerate');
      if (dupGen.length) issues.push(`DO ${r.doAfterGenerate} after Bill Generate also on ${dupGen.join(', ')}`);
      if (!r.failed && !r.doAfterGenerate) issues.push('no DO number after Bill Generate');
      return issues;
    };
    const table = [
      'Counter | Patient selected | DO after Add | Patient on screen after Add | Line shown | Add took | DO after Bill Generate | Patient after Bill Generate | Result',
      ...all.map((r) => {
        const issues = issuesOf(r);
        return [
          `Counter ${r.counter}`, r.patient, r.doAfterAdd || '-', r.patientAfterAdd || '-',
          r.lineShown === null ? '-' : r.lineShown ? 'yes' : 'NO', r.addMs === null ? '-' : `${r.addMs} ms`,
          r.doAfterGenerate || '-', r.patientAfterGenerate || '-', issues.length ? `ISSUE: ${issues.join('; ')}` : 'fine',
        ].join(' | ');
      }),
    ];
    if (all.length < expected) table.push(`(only ${all.length} of ${expected} counters reported a result)`);
    const clickSpread = all.filter((r) => r.clickOffsetMs !== null).map((r) => r.clickOffsetMs);
    if (clickSpread.length) table.push(`Add clicked within ${Math.max(...clickSpread) - Math.min(...clickSpread)} ms of each other`);
    await testInfo.attach('All counters - DO number per patient', { body: table.join('\n'), contentType: 'text/plain' });
    // the whole table once in the console (first counter to get here)
    try {
      fs.writeFileSync(path.join(dir, 'printed.flag'), '', { flag: 'wx' });
      console.log(`\n${table.join('\n')}\n`);
      fs.writeFileSync(path.join(dir, 'summary.txt'), table.join('\n'));
    } catch { /* already printed by another counter */ }

    // this counter's own issues -> test marked failed in the report (screenshots above are the proof)
    const mine = issuesOf(result);
    for (const issue of mine) testInfo.annotations.push({ type: 'Concurrency issue', description: issue });
    expect.soft(mine, `Counter ${counter} (patient ${patientId}): concurrency issue`).toEqual([]);
  });
}
