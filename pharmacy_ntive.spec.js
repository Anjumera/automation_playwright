
// BEH 3rd mail _nagative QTY

// Pharmacy Bill Entry - pharmacy_ntive.json. Stock race check: can two (or more) Adds at the same moment sell more than
// the available stock?
//
// Scenario (8 users, same store, ONE laptop, one worker per user):
//   Phase 1 - draft bill: login -> Pharmacy Bill Entry -> own patient + doctor -> FIRST item(s) of "items" -> Add
//             -> remember the DO number -> Log Out. (no Bill Generate: the bill stays a draft)
//   Phase 2 - login again -> open the own draft by its DO number (DO box + Show) -> LAST item of "items"
//             (the race item, e.g. 101119 qty 130) -> all users click Add at the SAME moment
//             -> accepted / refused recorded + screenshot -> Bill Generate (DO number + screenshot).
//   Then every user reads the Available Qty of the race item again and the users are compared.
//
// Expected: the Adds that do not fit are refused ("Cannot Proceed -- Available Stock In The Warehouse ... is ...").
//           Accepted qty in total <= Available Qty before, and the Available Qty never goes below 0.
// ISSUE (test marked failed, screenshots "After race Add" are the proof):
//   - more Adds accepted than the stock allows / Available Qty negative afterwards
//   - the reopened draft shows another patient or misses its first line
// The Print Bill report is not used.
//
// Run with one worker per user so all of them can click Add together:
//   PowerShell:  npx playwright test BEH_automation/pharmacy_ntive.spec.js --project=chromium --workers=8

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

// Data file: looked up in the tests folder, then the project root. First one found is used.
const DATA_FILES = ['pharmacy_ntive.json'];
const dataPath = DATA_FILES.flatMap((f) => [path.join(__dirname, f), path.join(process.cwd(), f)]).find((p) => fs.existsSync(p));
if (!dataPath) throw new Error(`${DATA_FILES.join(' / ')} not found (tests folder or project root)`);
const data = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));

// Login URL is read from the JSON ("baseUrl"; "url" also accepted)
const BASE_URL = data.baseUrl || data.url;
if (!BASE_URL) throw new Error(`"baseUrl" is missing in the JSON file that was loaded: ${dataPath}`);
const testCases = data.testCases;

// Default is "chromium" so the test title gets @chromium and matches --project=chromium
const BROWSERS = (process.env.BROWSERS || 'chromium')
  .split(',')
  .map((b) => b.trim().toLowerCase())
  .filter(Boolean);

const CASH_PAID = process.env.CASH_PAID || '1100000';
// How long a ready user waits for the others before clicking Add anyway / for the others' results
const SYNC_TIMEOUT = Number(process.env.SYNC_TIMEOUT || 5 * 60 * 1000);
// All users click Add this long after the last one became ready
const RELEASE_DELAY = 2000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (s) => { const n = parseFloat(String(s).replace(/,/g, '')); return Number.isNaN(n) ? null : n; };

// Item dropdown that opens under Item Code while typing: <div id="searchxitem"><table id="searchtable"> rows of
// <td><a onclick="pickResult('100001',...)"> 100001</a></td><td>Gold_CG103</td>...
// Only this dropdown is used - the search icon / its popup list is never clicked.
const SUGGESTIONS = '#searchxitem #searchtable td a:visible';

// "Available Qty" of a dropdown row. Pharmacy columns: Item Code | Description | OPD Price | Pack Size | Available Qty
// (the column is found by its header, so a changed column order still works)
async function rowStock(link) {
  const row = link.locator('xpath=ancestor::tr[1]');
  const col = await row.evaluate((tr) => [...tr.closest('table').querySelectorAll('th')]
    .findIndex((th) => /Available\s*Qty/i.test(th.innerText)));
  return (await row.locator('td').nth(col >= 0 ? col : 4).innerText()).trim();
}

// Dropdown link for exactly this item code
function codeLink(page, code) {
  return page.locator(SUGGESTIONS).filter({ hasText: new RegExp(`^\\s*${code}\\s*$`) }).first();
}

// Read the item's Available Qty by typing its code in Item Code - nothing is picked, the box is cleared again
async function readStock(page, code) {
  const chargeInput = page.locator('#xitem');
  await chargeInput.fill('');
  await chargeInput.pressSequentially(code, { delay: 150 });
  const link = codeLink(page, code);
  const stock = await link.waitFor({ state: 'visible', timeout: 10000 }).then(() => rowStock(link)).catch(() => 'not shown');
  await chargeInput.fill('');
  // close the dropdown so it does not cover the screen
  await page.locator('#searchxitem').evaluate((e) => { e.innerHTML = ''; }).catch(() => {});
  return stock;
}

// Pick a link from a search dropdown. Every key press starts a new search and redraws the dropdown; with many users
// the answers come late, so the link can be redrawn while it is clicked ("Element is not visible"). Wait for the
// searches to settle, click, and if that fails call the link's own onclick (same as clicking it) - up to 3 tries.
async function pickLink(page, link) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await link.waitFor({ state: 'attached', timeout: 15000 }).catch(() => {});
    if (await link.click({ force: true, timeout: 5000 }).then(() => true).catch(() => false)) return;
    if (await link.evaluate((a) => { a.onclick(); return true; }, null, { timeout: 5000 }).catch(() => false)) return;
  }
  throw new Error('could not pick from the search dropdown (it kept redrawing)');
}

// Type the item code, pick exactly that row from the dropdown, fill the qty. Returns the Available Qty shown in the row.
async function chooseItem(page, item) {
  const code = String(item.code);
  const chargeInput = page.locator('#xitem');
  await chargeInput.waitFor({ state: 'visible', timeout: 120000 });
  await chargeInput.click();
  // fill() does not fire the dropdown (it opens on keyup): type key by key, then pick from the dropdown
  await chargeInput.fill('');
  await chargeInput.pressSequentially(code, { delay: 150 });
  const match = codeLink(page, code);
  await match.waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  const stock = await rowStock(match);
  await pickLink(page, match);
  if (item.qty) {
    const qtyInput = page.locator('#xqtyord');
    await qtyInput.waitFor({ state: 'visible', timeout: 120000 });
    await qtyInput.click();
    await qtyInput.fill(String(item.qty));
  }
  return stock;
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

// Login -> Bangladesh Eye Hospital -> Main Menu -> Pharmacy -> Pharmacy Bill Entry
async function openPharmacyBillEntry(page, tc, ZAB) {
  await gotoWithRetry(page, BASE_URL);
  await page.getByRole('textbox', { name: 'Enter User ID' }).fill(tc.user.id, ZAB);
  await page.getByRole('textbox', { name: 'Enter Password' }).fill(tc.user.password, ZAB);
  await page.getByRole('button', { name: 'LOGIN' }).click(ZAB);
  await page.getByRole('link', { name: /Bangladesh Eye Hospital/ }).click(ZAB);
  await page.getByTitle('Main Menu').locator('i').click(ZAB);
  // the name has to end right after "Entry" (so "Pharmacy Bill Entry2" etc. is not matched)
  const billEntry = page.getByRole('link', { name: /Pharmacy Bill Entry\s*$/ });
  // the "Pharmacy" menu itself: name is "<icon> Pharmacy <arrow icon>", so only symbols may surround the word
  // (not "Pharmacy Charges" etc.). After a second login the menu can already be open - clicking it then would close it.
  const pharmacy = page.getByRole('link', { name: /^\W*Pharmacy\W*$/ }).first();
  await pharmacy.waitFor({ state: 'visible', timeout: 120000 });
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (await billEntry.isVisible().catch(() => false)) break;
    await pharmacy.click(ZAB);
    await billEntry.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  }
  await billEntry.click(ZAB);
  await page.locator('#xpatient').waitFor({ state: 'visible', timeout: 120000 });
}

// Open a draft bill by its DO number (DO box + Show). The DO dropdown can refresh while it is clicked
// ("Element is not visible") - then its own pickResult() is called, the same thing the link's onclick does.
async function openDraft(page, doNum, ZAB) {
  const doInput = page.locator('#xdornum');
  await doInput.click(ZAB);
  await doInput.fill('');
  await doInput.pressSequentially(doNum, { delay: 100 });
  const doLink = page.locator('#searchxdornum #searchtable td a').filter({ hasText: doNum }).first();
  if (await doLink.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false)) {
    await pickLink(page, doLink).catch(() => {});
  }
  await page.locator('#showrecord').click(ZAB);
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  await expect(doInput, `draft ${doNum} did not open again`).toHaveValue(new RegExp(doNum), ZAB);
}

// Bill Generate with the fixed paid amount; the bill is closed afterwards (no draft left open)
async function billGenerate(page, ZAB) {
  const paid = page.locator('#xpaid');
  await paid.waitFor({ state: 'visible', timeout: 120000 });
  await paid.fill(CASH_PAID);
  await page.getByRole('button', { name: /Bill Generate/ }).click(ZAB);
  await expect(page.locator('#xdornum')).toHaveValue(/^\s*DO/i, { timeout: 120000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
}

// Bill lines of the open bill that contain this item code
function billLine(page, code) {
  return page.locator('#posdetailListTable tbody tr').filter({ hasText: code });
}

// ---- Sharing between the users (each runs in its own worker process): small JSON files in this run's results folder
function syncDir(testInfo) {
  const dir = path.join(testInfo.project.outputDir, 'pharmacy-ntive-sync');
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

// What this worker's user has recorded so far (written for the others if the test fails half way)
let current = null;

test.describe.configure({ mode: 'parallel' });

test.afterEach(async ({ browser }, testInfo) => {
  if (!current) return;
  // a user that failed half way must not keep the others waiting
  const { dir, result, tc } = current;
  current = null;
  const failed = String((testInfo.error && testInfo.error.message) || 'test failed').split('\n')[0];
  writeJson(path.join(dir, `ready-${result.user}.json`), { user: result.user, at: Date.now(), dead: true });
  writeJson(path.join(dir, `added-${result.user}.json`), { user: result.user, dead: true });

  // never leave the draft bill open: log in again in a fresh browser, open the draft and Bill Generate it
  if (result.draftDo && !result.billDo) {
    const ZAB = { timeout: 120000 };
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('dialog', (d) => d.accept().catch(() => {}));
    try {
      await openPharmacyBillEntry(page, tc, ZAB);
      await openDraft(page, result.draftDo, ZAB);
      await billGenerate(page, ZAB);
      result.billDo = (await page.locator('#xdornum').inputValue().catch(() => '')).trim();
      result.billPatient = (await page.locator('#xpatient').inputValue().catch(() => '')).trim();
      console.log(`User ${result.user}: draft ${result.draftDo} closed after the failure -> Bill Generate DO ${result.billDo || '-'}`);
      await testInfo.attach(`Bill Generate after failure - User ${result.user}`, {
        body: await page.screenshot({ fullPage: true }), contentType: 'image/png',
      });
    } catch (e) {
      console.log(`User ${result.user}: could NOT close draft ${result.draftDo} - ${String(e.message).split('\n')[0]}`);
    } finally {
      await context.close().catch(() => {});
    }
  }
  writeJson(path.join(dir, `result-${result.user}.json`), { ...result, failed });
});

for (const [index, tc] of testCases.entries()) {
  const browser = BROWSERS[index % BROWSERS.length];
  const user = index + 1;

  test(`Pharmacy stock race - User ${user} - ${tc.name} @${browser}`, async ({ page }, testInfo) => {
    test.setTimeout(20 * 60 * 1000); // two logins + waiting for the other users

    const patientId = String(tc.patient.id);
    const doctorId = String(tc.doctor.id);
    // all items but the last go into the draft (phase 1); the LAST item is the race item (phase 2)
    const items = tc.items || [];
    if (items.length < 2) throw new Error(`${tc.name}: "items" needs at least 2 entries (draft item(s) + race item)`);
    const draftItems = items.slice(0, -1);
    const raceItem = items[items.length - 1];
    const raceCode = String(raceItem.code);
    const raceQty = num(raceItem.qty || 1);

    // ZAB pages load slowly when many users run at once: give each ZAB step up to 2 min
    const ZAB = { timeout: 120000 };

    // users that run together: all of them when there is one worker per user
    const expected = Math.min(testCases.length, testInfo.config.workers);
    if (testInfo.config.workers < testCases.length) {
      console.log(`User ${user}: only ${testInfo.config.workers} workers for ${testCases.length} users - ` +
        `not all users can click Add together (use --workers=${testCases.length})`);
    }
    const dir = syncDir(testInfo);
    const result = {
      user, patient: patientId, draftDo: '', reopenedDo: '', reopenedPatient: '', draftLineShown: null,
      raceCode, raceQty, stockBefore: '', accepted: null, message: '', addMs: null, clickOffsetMs: null,
      billDo: '', billPatient: '', generateError: '', stockAfter: '',
    };
    current = { dir, result, tc };

    // Messages the server shows as browser pop-ups (alert / confirm) - kept and accepted
    const dialogs = [];
    page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept().catch(() => {}); });

    const patientInput = page.locator('#xpatient');
    const doctorInput = page.locator('#xdoctor');
    const doInput = page.locator('#xdornum');
    const addBtn = page.getByRole('button', { name: /^[^A-Za-z]*Add\s*$/ }).first();

    // ---- Phase 1: draft bill with the first item(s), then Log Out
    await openPharmacyBillEntry(page, tc, ZAB);

    await patientInput.click();
    await patientInput.fill('');
    await patientInput.pressSequentially(patientId, { delay: 100 });
    // slow server: the patient dropdown can take long - wait for it, otherwise it opens late over the Doctor ID box
    const patientLink = page.getByRole('link', { name: patientId }).first();
    if (await patientLink.waitFor({ state: 'visible', timeout: 30000 }).then(() => true).catch(() => false)) {
      await pickLink(page, patientLink);
    }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

    // focus instead of click: a dropdown still open over the box would take the click (fill does not need the pointer)
    await doctorInput.focus();
    await doctorInput.fill(doctorId);
    const doctorLink = page.getByRole('link', { name: doctorId }).first();
    if (await doctorLink.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)) {
      await pickLink(page, doctorLink);
    } else {
      await doctorInput.focus();
    }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

    for (const item of draftItems) {
      await chooseItem(page, item);
      const dialogsBefore = dialogs.length;
      await addBtn.click();
      // a missing line is recorded as an issue (seen once: DO given + "Information! ... Available Stock" but no line), not a stop
      const shown = await billLine(page, String(item.code)).first()
        .waitFor({ state: 'visible', timeout: 60000 }).then(() => true).catch(() => false);
      if (!shown) {
        // the server's reason, e.g. "Cannot Proceed -- Charge Code is Inactive" (seen for an active item)
        const refusal = page.getByText(/Cannot\s*Proceed/i).first();
        const onPage = (await refusal.isVisible().catch(() => false)) ? (await refusal.innerText().catch(() => '')).trim() : '';
        const reason = (dialogs.slice(dialogsBefore).join(' | ') || onPage).replace(/\s+/g, ' ').slice(0, 200);
        result.draftAddIssue = `draft line ${item.code} did not appear after Add${reason ? ` - "${reason}"` : ''}`;
        await testInfo.attach(`Draft Add refused - User ${user} - ${item.code}`, {
          body: await page.screenshot({ fullPage: true }), contentType: 'image/png',
        });
        console.log(`User ${user}: ${result.draftAddIssue}`);
      }
    }
    await expect(doInput, 'no DO number for the draft bill after Add').toHaveValue(/^\s*DO/i, ZAB);
    result.draftDo = (await doInput.inputValue()).trim();
    console.log(`User ${user}: draft bill ${result.draftDo} for patient ${patientId} (${draftItems.map((i) => i.code).join(', ')})`);
    await testInfo.attach(`Draft bill - User ${user} - patient ${patientId}`, {
      body: await page.screenshot({ fullPage: true }), contentType: 'image/png',
    });

    // the Log Out icon is in a hidden menu: open its link directly (same as clicking it)
    const logoutHref = await page.locator('a[title="Log Out"]').first().getAttribute('href', ZAB);
    await page.goto(new URL(logoutHref, page.url()).href, { waitUntil: 'commit', timeout: 120000 });
    await page.getByRole('textbox', { name: 'Enter User ID' }).waitFor({ state: 'visible', timeout: 120000 });
    console.log(`User ${user}: logged out`);

    // ---- Phase 2: login again, open the own draft by its DO number
    await openPharmacyBillEntry(page, tc, ZAB);
    await openDraft(page, result.draftDo, ZAB);
    result.reopenedDo = (await doInput.inputValue()).trim();
    result.reopenedPatient = (await patientInput.inputValue().catch(() => '')).trim();
    result.draftLineShown = await billLine(page, String(draftItems[0].code)).first()
      .waitFor({ state: 'visible', timeout: 30000 }).then(() => true).catch(() => false);
    console.log(`User ${user}: reopened ${result.reopenedDo} | patient ${result.reopenedPatient || '-'} | ` +
      `draft line ${result.draftLineShown ? 'shown' : 'NOT shown'}`);

    // race item chosen, qty filled - only Add is left
    result.stockBefore = await chooseItem(page, raceItem);
    const linesBefore = await billLine(page, raceCode).count();
    await addBtn.waitFor({ state: 'visible', timeout: 60000 });

    // tell the others this user is ready, wait for all of them, then click Add together
    writeJson(path.join(dir, `ready-${user}.json`), { user, at: Date.now() });
    console.log(`User ${user}: ${raceCode} x ${raceQty} chosen (Available Qty ${result.stockBefore}) - waiting for the other users`);
    const ready = await waitForAll(dir, 'ready-', expected);
    const release = Math.max(...ready.map((r) => r.at)) + RELEASE_DELAY;
    while (Date.now() < release) await sleep(Math.max(1, Math.min(50, release - Date.now())));
    const clickAt = Date.now();
    result.clickOffsetMs = clickAt - release;
    const dialogsBefore = dialogs.length;
    await addBtn.click();

    // accepted = a new line for the race item appears; refused = "Cannot Proceed ..." (pop-up or on the page)
    const refusedText = page.getByText(/Cannot\s*Proceed/i).first();
    const end = Date.now() + 60000;
    while (Date.now() < end) {
      if (dialogs.length > dialogsBefore) break;
      if (await refusedText.isVisible().catch(() => false)) break;
      if ((await billLine(page, raceCode).count()) > linesBefore) break;
      await sleep(200);
    }
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    result.addMs = Date.now() - clickAt;
    const popUp = dialogs.slice(dialogsBefore).join(' | ');
    const onPage = (await refusedText.isVisible().catch(() => false)) ? (await refusedText.innerText().catch(() => '')).trim() : '';
    result.message = (popUp || onPage).replace(/\s+/g, ' ').slice(0, 300);
    result.accepted = !/Cannot\s*Proceed/i.test(result.message) && (await billLine(page, raceCode).count()) > linesBefore;
    console.log(`User ${user}: race Add ${result.accepted ? 'ACCEPTED' : 'refused'} after ${result.addMs} ms` +
      `${result.message ? ` - "${result.message}"` : ''}`);
    await testInfo.attach(`After race Add - User ${user} - ${result.accepted ? 'accepted' : 'refused'}`, {
      body: await page.screenshot({ fullPage: true }), contentType: 'image/png',
    });

    // wait until every user's Add is done, then read the Available Qty again (before Bill Generate: Item Code is locked after it)
    writeJson(path.join(dir, `added-${user}.json`), { user });
    await waitForAll(dir, 'added-', expected);
    await page.waitForTimeout(2000);
    result.stockAfter = await readStock(page, raceCode);
    console.log(`User ${user}: Available Qty of ${raceCode} after all Adds: ${result.stockAfter}`);
    await testInfo.attach(`Stock after all Adds - User ${user}`, {
      body: await page.screenshot({ fullPage: true }), contentType: 'image/png',
    });

    // Bill Generate: fixed paid amount -> DO number and patient of the generated bill + screenshot
    await billGenerate(page, ZAB);
    if (await page.getByRole('heading', { name: /HTTP Status 500/ }).isVisible().catch(() => false)) {
      result.generateError = 'HTTP 500 from the server on Bill Generate';
    }
    result.billDo = (await doInput.inputValue().catch(() => '')).trim();
    result.billPatient = (await patientInput.inputValue().catch(() => '')).trim();
    console.log(`User ${user}: Bill Generate -> DO ${result.billDo || '-'} for patient ${result.billPatient || '-'}` +
      `${result.generateError ? ` - ${result.generateError}` : ''}`);
    testInfo.annotations.push({ type: 'DO number', description: `${result.billDo || '-'} for patient ${patientId}` });
    await testInfo.attach(`After Bill Generate - User ${user} - patient ${patientId}`, {
      body: await page.screenshot({ fullPage: true }), contentType: 'image/png',
    });

    // ---- Compare all users
    writeJson(path.join(dir, `result-${user}.json`), result);
    current = null;
    const all = (await waitForAll(dir, 'result-', expected)).sort((a, b) => a.user - b.user);
    const before = Math.max(...all.map((r) => num(r.stockBefore)).filter((n) => n !== null));
    const afterValues = all.map((r) => num(r.stockAfter)).filter((n) => n !== null);
    const after = afterValues.length ? Math.min(...afterValues) : null;
    const acceptedUsers = all.filter((r) => r.accepted);
    const acceptedQty = acceptedUsers.reduce((s, r) => s + (r.raceQty || 0), 0);
    // users may ask different qtys: compare the total accepted qty with the stock before (0 / negative stock -> nothing fits)
    const requestedQty = all.reduce((s, r) => s + (r.raceQty || 0), 0);
    const qtyList = [...new Set(all.map((r) => r.raceQty))].join('/');

    const overall = [];
    if (Number.isFinite(before) && acceptedQty > Math.max(0, before)) {
      overall.push(`${acceptedUsers.length} Adds accepted, ${acceptedQty} in total, but Available Qty before was ${before}`);
    }
    if (after !== null && after < 0) overall.push(`Available Qty went NEGATIVE: ${after}`);
    // accepted Adds in the order they finished (click time + Add duration); the users whose Add pushed the
    // running total past the Available Qty before are the ones that oversold the stock
    const finishedAt = (r) => (r.clickOffsetMs || 0) + (r.addMs || 0);
    const overUsers = new Set();
    let runningQty = 0;
    for (const r of [...acceptedUsers].sort((a, b) => finishedAt(a) - finishedAt(b))) {
      runningQty += r.raceQty || 0;
      if (Number.isFinite(before) && runningQty > Math.max(0, before)) overUsers.add(r.user);
    }
    // stock went negative without the accepted total exceeding it -> cannot tell who, mark every accepted user
    if (overall.length && !overUsers.size) for (const r of acceptedUsers) overUsers.add(r.user);
    const ownIssues = (r) => {
      const issues = [];
      if (r.failed) issues.push(`test failed: ${r.failed}`);
      if (r.draftAddIssue) issues.push(r.draftAddIssue);
      if (r.reopenedPatient && r.reopenedPatient !== r.patient) issues.push(`reopened draft showed patient ${r.reopenedPatient}`);
      if (r.draftLineShown === false) issues.push('reopened draft did not show its first line');
      if (r.generateError) issues.push(r.generateError);
      if (!r.failed && !r.generateError && !r.billDo) issues.push('no DO number after Bill Generate');
      if (r.billDo && r.draftDo && r.billDo !== r.draftDo) issues.push(`bill generated as ${r.billDo}, draft was ${r.draftDo}`);
      if (r.billPatient && r.billPatient !== r.patient) issues.push(`generated bill showed patient ${r.billPatient}`);
      return issues;
    };

    // race Adds in the order they finished: qty, result and running total of the accepted qty
    let running = 0;
    const raceRows = all.filter((r) => r.accepted !== null).sort((a, b) => finishedAt(a) - finishedAt(b)).map((r) => {
      if (r.accepted) running += r.raceQty || 0;
      const res = r.accepted
        ? `accepted${overUsers.has(r.user) ? ` - PAST STOCK (${running} > ${before})` : ''}`
        : `refused: ${(r.message || '-').replace(/^\s*Warning!\s*Cannot\s*Proceed\s*-*\s*/i, '')}`;
      return [`User ${r.user}`, r.billDo || r.draftDo || '-', r.patient, String(r.raceQty), res, r.accepted ? String(running) : '-'];
    });
    const raceHead = ['User', 'DO number', 'Patient ID', 'Qty', 'Result', 'Running total'];
    const widths = raceHead.map((h, c) => Math.max(h.length, ...raceRows.map((row) => row[c].length)));
    const fmt = (row) => row.map((cell, c) => cell.padEnd(widths[c])).join(' | ').trimEnd();
    const raceTable = [fmt(raceHead), widths.map((w) => '-'.repeat(w)).join('-+-'), ...raceRows.map(fmt),
      ...all.filter((r) => r.accepted === null).map((r) => `  User ${r.user} did not race (${r.failed || 'no result'})`)];

    const table = [
      `Race item ${raceCode}: Available Qty before ${Number.isFinite(before) ? before : '-'} | ${all.length} users (qty ${qtyList}) = ` +
        `${requestedQty} requested | ${acceptedUsers.length} accepted = ${acceptedQty} | Available Qty after ${after === null ? '-' : after}`,
      `Expected: accepted qty in total <= Available Qty before (the rest refused with "Cannot Proceed ...") and the stock never goes below 0`,
      `RESULT: ${overall.length ? `ISSUE - ${overall.join('; ')}` : 'fine - stock was not oversold'}`,
      '',
      ...raceTable,
      '',
      'User | Patient | Draft DO | Reopened: patient / first line | Available Qty before | Race Add | Add took | Message | ' +
        'Bill Generate: DO / patient | Available Qty after | Own issues',
      ...all.map((r) => [
        `User ${r.user}`, r.patient, r.draftDo || '-',
        `${r.reopenedPatient || '-'} / ${r.draftLineShown === null ? '-' : r.draftLineShown ? 'yes' : 'NO'}`,
        r.stockBefore || '-',
        r.accepted === null ? '-' : r.accepted ? `ACCEPTED${overUsers.has(r.user) ? ' (past stock)' : ''}` : 'refused',
        r.addMs === null ? '-' : `${r.addMs} ms`, r.message || '-',
        `${r.billDo || '-'} / ${r.billPatient || '-'}`, r.stockAfter || '-',
        ownIssues(r).join('; ') || 'none',
      ].join(' | ')),
    ];
    if (all.length < expected) table.push(`(only ${all.length} of ${expected} users reported a result)`);
    const offsets = all.filter((r) => r.clickOffsetMs !== null && r.clickOffsetMs !== undefined).map((r) => r.clickOffsetMs);
    if (offsets.length) table.push(`Race Add clicked within ${Math.max(...offsets) - Math.min(...offsets)} ms of each other`);
    await testInfo.attach('All users - stock race summary', { body: table.join('\n'), contentType: 'text/plain' });
    try {
      fs.writeFileSync(path.join(dir, 'printed.flag'), '', { flag: 'wx' });
      console.log(`\n${table.join('\n')}\n`);
      fs.writeFileSync(path.join(dir, 'summary.txt'), table.join('\n'));
    } catch { /* already printed by another user */ }

    // stock oversold -> only the accepted users whose Add pushed the total past the stock are marked failed
    // (their "After race Add" screenshot shows the accepted line); the user's own draft problems -> that user is marked failed
    const pastStock = overall.length && overUsers.has(result.user)
      ? [`Add of ${result.raceQty} pushed the accepted total past Available Qty ${before}`, ...overall] : [];
    const mine = [...ownIssues(result), ...pastStock];
    for (const issue of mine) testInfo.annotations.push({ type: 'Issue', description: issue });
    testInfo.annotations.push({ type: 'Race Add', description: `${result.accepted ? 'ACCEPTED' : 'refused'}${result.message ? ` - ${result.message}` : ''}` });
    expect.soft(mine, `User ${user} (patient ${patientId})`).toEqual([]);
  });
}
