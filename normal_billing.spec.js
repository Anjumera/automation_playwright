
// Pharmacy Bill Entry (the OLD screen, not "Entry2") - item&qty.json, one test per test case.
// Menu navigation follows hasan_new-billing.spec.js (60 s per ZAB step); only the last menu link differs.

// old _pharmacy_billing
// Items in the JSON: "code" filled = fixed item, "code": "" = random pick from the suggestion list.
// After Bill Generate the Print Bill button is clicked and the bill report is screenshotted into the HTML report.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

// Data file: looked up in the tests folder, then the project root. First one found is used.
const DATA_FILES = ['normal_billing.json'];
const dataPath = DATA_FILES.flatMap((f) => [path.join(__dirname, f), path.join(process.cwd(), f)]).find((p) => fs.existsSync(p));
if (!dataPath) throw new Error(`${DATA_FILES.join(' / ')} not found (tests folder or project root)`);
const data = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));

// Login URL is read from the JSON ("baseUrl"; "url" also accepted)
const BASE_URL = data.baseUrl || data.url;
if (!BASE_URL) throw new Error(`"baseUrl" is missing in the JSON file that was loaded: ${dataPath}`);
const testCases = data.testCases;

// Browsers are chosen from the command line:
//   PowerShell:  $env:BROWSERS="chrome,edge"; npx playwright test BEH_automation/normal_billing.spec.js --headed --workers=2
// Default is "chromium" so the test title gets @chromium and matches --project=chromium
const BROWSERS = (process.env.BROWSERS || 'chromium')
  .split(',')
  .map((b) => b.trim().toLowerCase())
  .filter(Boolean);

const CASH_PAID = process.env.CASH_PAID || '1100000';
// Item with an EMPTY code -> type this text in the Charge Code box and pick a random suggestion
const RANDOM_SEARCH = process.env.RANDOM_SEARCH || '100';

// ZAB search list rows are <a onclick="pickResult('<value>','<inputId>',...)">: type key by key (fill() does not
// fire the onkeyup lookup), then pick one random row. Returns the picked code.
async function selectRandomVisibleOption(page, inputId, search) {
  const input = page.locator(`#${inputId}`);
  const results = page.locator(`a[onclick^="pickResult('"][onclick*="','${inputId}',"]:visible`);
  for (let attempt = 1; attempt <= 3; attempt++) {
    await input.click();
    await input.fill('');
    await input.pressSequentially(search, { delay: 150 });
    if (!(await results.first().waitFor({ state: 'visible', timeout: 30000 }).then(() => true).catch(() => false))) continue;
    const count = await results.count();
    const chosen = results.nth(Math.floor(Math.random() * count));
    const code = (await chosen.getAttribute('onclick')).match(/^pickResult\('([^']*)'/)[1];
    if (await clickAndSettle(page, chosen, input, code)) {
      console.log(`Charge code: ${count} found | randomly selected ${code}`);
      return code;
    }
  }
  throw new Error(`Charge code: no "${search}" suggestion could be picked (3 tries)`);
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

// Picking a row runs getDesc(), which for some fields POSTs the whole form and reloads the page. Under load that reload
// can take far longer than 5 s; typing the next field meanwhile loses the value. Wait for the reload, then check the value.
async function clickAndSettle(page, row, input, value) {
  const formPost = page.waitForRequest((r) => r.method() === 'POST' && r.isNavigationRequest(), { timeout: 3000 }).catch(() => null);
  const loaded = page.waitForEvent('load', { timeout: 120000 }).catch(() => null);
  await row.click();
  if (await formPost) await loaded;
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  return expect(input).toHaveValue(value, { timeout: 15000 }).then(() => true).catch(() => false);
}

// ZAB search box (patient / doctor / charge code): fill() does NOT fire its onkeyup lookup, so type key by key,
// then click the exact row (pickResult('<value>', ...)). "No Data Found" -> fail at once instead of hanging later.
async function pickFromHelp(page, inputId, value, label) {
  const input = page.locator(`#${inputId}`);
  await input.waitFor({ state: 'visible', timeout: 60000 });
  for (let attempt = 1; attempt <= 3; attempt++) {
    await input.click();
    await input.fill('');
    await input.pressSequentially(value, { delay: 100 });
    const row = page.locator(`a[onclick^="pickResult('${value}','${inputId}'"]:visible`).first();
    const noData = page.getByText('No Data Found').first();
    const found = await Promise.race([
      row.waitFor({ state: 'visible', timeout: 30000 }).then(() => 'row'),
      noData.waitFor({ state: 'visible', timeout: 30000 }).then(() => 'none'),
    ]).catch(() => 'timeout');
    // "No Data Found" can flash while the last keys are still being looked up: give it a moment, then decide
    if (found === 'row' || (found === 'none' && (await row.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false)))) {
      if (await clickAndSettle(page, row, input, value)) return;
      console.log(`${label} "${value}": value lost after the page reload - picking again (try ${attempt})`);
      continue;
    }
    if (found === 'none' && attempt === 3) throw new Error(`${label} "${value}" not found in ZAB (No Data Found) - check the JSON test data`);
  }
  throw new Error(`${label} "${value}": search list never showed it (3 tries)`);
}

// Click that survives a menu that is still sliding in ("element is outside of the viewport"): normal click, then DOM click
async function clickMenu(page, locator) {
  await locator.waitFor({ state: 'visible', timeout: 60000 });
  try {
    await locator.click({ timeout: 10000 });
  } catch {
    await locator.evaluate((el) => el.click());
  }
}

test.describe.configure({ mode: 'parallel' });

for (const [index, tc] of testCases.entries()) {
  const browser = BROWSERS[index % BROWSERS.length];

  test(`Pharmacy Bill Entry - ${tc.name} @${browser}`, async ({ page }, testInfo) => {
    test.setTimeout(20 * 60 * 1000); // longer: login retries use part of it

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

    // Playwright silently DISMISSES alert/confirm popups: log them (stock / qty messages) and accept them
    const dialogs = [];
    page.on('dialog', async (d) => {
      dialogs.push(d.message());
      console.log(`[${tc.name}] dialog (${d.type()}): ${d.message()}`);
      await d.accept().catch(() => {});
    });

    // 1. Login (a busy server sometimes swallows the first LOGIN: open the page again and retry once)
    const hospital = page.getByRole('link', { name: /Bangladesh Eye Hospital/ });
    for (let attempt = 1; attempt <= 2; attempt++) {
      await gotoWithRetry(page, BASE_URL);
      await page.getByRole('textbox', { name: 'Enter User ID' }).fill(tc.user.id, ZAB);
      await page.getByRole('textbox', { name: 'Enter Password' }).fill(tc.user.password, ZAB);
      await page.getByRole('button', { name: 'LOGIN' }).click(ZAB);
      if (await hospital.waitFor({ state: 'visible', timeout: 60000 }).then(() => true).catch(() => false)) break;
      if (attempt === 2) throw new Error('Login: hospital link never appeared after 2 login attempts');
      console.log(`[${tc.name}] login stuck - retrying`);
    }

    // 2-3. Hospital -> Main Menu -> Billing -> Bill Entry
    await hospital.click(ZAB);
    await page.getByTitle('Main Menu').locator('i').click(ZAB);
    await clickMenu(page, page.getByRole('link', { name: /Billing/ }).first());
    // "Bill Entry" must NOT match "Bill Entry2": the name has to end right after "Entry"
    await clickMenu(page, page.getByRole('link', { name: /Bill Entry\s*$/ }));

    // 4-5. Patient, Doctor
    await pickFromHelp(page, 'xpatient', patientId, 'Patient');
    await pickFromHelp(page, 'xdoctor', doctorId, 'Doctor');

    // 6-8. For each item: charge code (fixed or random) -> qty -> Add
    for (const item of items) {
      await page.locator('#xitem').waitFor({ state: 'visible', timeout: 15000 });
      let code;
      if (item.code) {
        code = String(item.code);
        console.log(`Charge code: fixed ${code}`);
        await pickFromHelp(page, 'xitem', code, 'Charge code');
      } else {
        code = await selectRandomVisibleOption(page, 'xitem', RANDOM_SEARCH);
      }

      if (item.qty) {
        const qtyInput = page.locator('#xqtyord');
        await qtyInput.waitFor({ state: 'visible', timeout: 15000 });
        await qtyInput.click();
        await qtyInput.fill(String(item.qty));
      }

      await page.getByRole('button', { name: /^[^A-Za-z]*Add\s*$/ }).first().click();
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      // The item must show up in the grid; if not, the app refused it (popup / page message) -> fail with that message
      // grid lines are plain <tr> rows with an SL link "...&xrow=N" (no DataTables class on this screen)
      // innermost <tr> only (the page layout is nested tables, outer rows contain the whole grid)
      const line = page.locator('tr:has(a[href*="xrow="]):not(:has(tr))').filter({ has: page.getByRole('cell', { name: code, exact: true }) }).first();
      if (!(await line.waitFor({ state: 'visible', timeout: 30000 }).then(() => true).catch(() => false))) {
        const pageMsg = await page.locator('[role="alert"], .alert').first().innerText().catch(() => '');
        throw new Error(`Add ${code} x${item.qty} was not added to the bill. App messages: ${[...dialogs, pageMsg].filter(Boolean).join(' / ') || '(none)'}`);
      }
      console.log(`[${tc.name}] added: ${(await line.innerText()).replace(/\s+/g, ' ')}`);
    }

    // 9. Submit bill: fixed paid amount -> Bill Generate
    const paid = page.locator('#xpaid');
    await paid.waitFor({ state: 'visible', timeout: 15000 });
    await paid.fill(CASH_PAID);
    await page.getByRole('button', { name: /Bill Generate/ }).click();

    // 10. Screenshot of the result, attached to the HTML report (for comparing runs)
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await testInfo.attach('After Bill Generate', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });

    // 11. Print Bill -> the bill report opens in a new tab/window (or inside the same page): screenshot it
    const printBtn = page.getByRole('button', { name: /Print\s*Bill/i })
      .or(page.getByRole('link', { name: /Print\s*Bill/i }))
      .first();
    await printBtn.waitFor({ state: 'visible', timeout: 60000 });
    // Print Bill is only enabled once the bill is really saved: fail with the reason instead of clicking a disabled button
    if (!(await expect(printBtn).toBeEnabled({ timeout: 60000 }).then(() => true).catch(() => false))) {
      throw new Error(`Bill Generate did not save the bill (Print Bill stays disabled). App messages: ${dialogs.join(' / ') || '(none)'}`);
    }
    const reportPromise = page.context().waitForEvent('page', { timeout: 30000 }).catch(() => null);
    await printBtn.click();
    const report = await reportPromise;
    if (report) {
      await report.waitForLoadState('load', { timeout: 60000 }).catch(() => {});
      console.log(`Print Bill: report opened in a new tab ${report.url()}`);
      await testInfo.attach('Bill Report', { body: await report.screenshot({ fullPage: true }), contentType: 'image/png' });
    } else {
      // no new tab: the report is shown in the same page (modal / iframe)
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      console.log('Print Bill: no new tab, report shown in the same page');
      await testInfo.attach('Bill Report', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    }

    // 12. Bill Entry button on the report -> back to the billing screen = process complete
    const reportPage = report || page;
    // the report's own button <a class="btn btn-primary" href="login?screen=oppos&command=Show&xdornum=DO--...">Bill Entry</a>,
    // NOT the hidden sidebar menu link "Bill Entry"
    await reportPage.locator('a.btn.btn-primary[href*="screen=oppos"][href*="xdornum="]')
      .filter({ hasText: /Bill\s*Entry/i })
      .first()
      .click(ZAB);
    await expect(reportPage.locator('#xpatient'), 'Billing screen did not open again after Bill Entry').toBeVisible(ZAB);
    console.log('Bill Entry: back on the billing screen - process complete');
  });
}
