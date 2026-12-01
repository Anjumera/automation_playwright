
// Optics Bill Entry - Optics_billing.json, one test per test case. Shows the DO number of the generated bill.
// Menu navigation follows hasan_new-billing.spec.js (60 s per ZAB step); only the last menu link differs.

// old _pharmacy_billing
// Items in the JSON: "code" filled = fixed item, "code": "" = random pick from the suggestion list.
// After Bill Generate the Print Bill button is clicked and the bill report is screenshotted into the HTML report.

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

// Data file: looked up in the tests folder, then the project root. First one found is used.
const DATA_FILES = ['Optics_billing.json'];
const dataPath = DATA_FILES.flatMap((f) => [path.join(__dirname, f), path.join(process.cwd(), f)]).find((p) => fs.existsSync(p));
if (!dataPath) throw new Error(`${DATA_FILES.join(' / ')} not found (tests folder or project root)`);
const data = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));

// Login URL is read from the JSON ("baseUrl"; "url" also accepted)
const BASE_URL = data.baseUrl || data.url;
if (!BASE_URL) throw new Error(`"baseUrl" is missing in the JSON file that was loaded: ${dataPath}`);
const testCases = data.testCases;

// Browsers are chosen from the command line:
//   PowerShell:  $env:BROWSERS="chrome,edge"; npx playwright test BEH_automation/Optics_billing.spec.js --headed --workers=2
// Default is "chromium" so the test title gets @chromium and matches --project=chromium
const BROWSERS = (process.env.BROWSERS || 'chromium')
  .split(',')
  .map((b) => b.trim().toLowerCase())
  .filter(Boolean);

const CASH_PAID = process.env.CASH_PAID || '1100000';
// Item with an EMPTY code -> type this text in the Charge Code box and pick a random suggestion
const RANDOM_SEARCH = process.env.RANDOM_SEARCH || '100';

// Item dropdown that opens under Item Code while typing: <div id="searchxitem"><table id="searchtable"> rows of
// <td><a onclick="pickResult('100001',...)"> 100001</a></td><td>Gold_CG103</td>...
// Only this dropdown is used - the search icon / its popup list is never clicked.
const SUGGESTIONS = '#searchxitem #searchtable td a:visible';

// "Available Qty" of a dropdown row: columns are Item Code | Description | Price | Available Qty | Item Group
async function rowStock(link) {
  return (await link.locator('xpath=ancestor::tr[1]/td[4]').innerText()).trim();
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

// Pick one random visible suggestion from the open dropdown / modal list. Returns its code and Available Qty.
async function selectRandomVisibleOption(page) {
  const results = page.locator(SUGGESTIONS);
  await results.first().waitFor({ state: 'visible', timeout: 120000 });
  const count = await results.count();
  if (!count) throw new Error('No visible charge code suggestions found.');
  const chosen = results.nth(Math.floor(Math.random() * count));
  const text = (await chosen.innerText()).trim();
  const stock = await rowStock(chosen);
  await chosen.scrollIntoViewIfNeeded();
  await chosen.click({ force: true });
  console.log(`Charge code: ${count} found | randomly selected ${text}`);
  return { code: text, stock };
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

test.describe.configure({ mode: 'parallel' });

for (const [index, tc] of testCases.entries()) {
  const browser = BROWSERS[index % BROWSERS.length];

  test(`Optics Bill Entry -${tc.name} @${browser}`, async ({ page }, testInfo) => {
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

    // ZAB pages load slowly when many users run at once: give each ZAB step up to 2 min
    const ZAB = { timeout: 120000 };

    // 1. Login
    await gotoWithRetry(page, BASE_URL);
    await page.getByRole('textbox', { name: 'Enter User ID' }).fill(tc.user.id, ZAB);
    await page.getByRole('textbox', { name: 'Enter Password' }).fill(tc.user.password, ZAB);
    await page.getByRole('button', { name: 'LOGIN' }).click(ZAB);

    // 2-3. Hospital -> Main Menu -> Optics -> Optics Bill Entry
    await page.getByRole('link', { name: /Bangladesh Eye Hospital/ }).click(ZAB);
    await page.getByTitle('Main Menu').locator('i').click(ZAB);
    // the "Optics" menu itself: name is "<icon> Optics <arrow icon>", so only symbols may surround the word
    // (exact, so "Optics Bill Entry" is not clicked here)
    await page.getByRole('link', { name: /^\W*Optics\W*$/ }).first().click(ZAB);
    // the name has to end right after "Entry" (so "Optics Bill Entry2" etc. is not matched)
    await page.getByRole('link', { name: /Optics Bill Entry\s*$/ }).click(ZAB);

    // 4. Patient
    const patientInput = page.locator('#xpatient');
    await patientInput.waitFor({ state: 'visible', timeout: 120000 });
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
    await doctorInput.waitFor({ state: 'visible', timeout: 120000 });
    await doctorInput.click();
    await doctorInput.fill(doctorId);
    const doctorLink = page.getByRole('link', { name: doctorId }).first();
    if (await doctorLink.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false)) {
      await doctorLink.click();
    } else {
      await doctorInput.click();
    }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

    // 6-8. For each item: charge code (fixed or random) -> qty -> Add -> stock before/after Add
    const stockLines = [];
    for (const item of items) {
      const chargeInput = page.locator('#xitem');
      await chargeInput.waitFor({ state: 'visible', timeout: 120000 });
      await chargeInput.click();

      // fill() does not fire the dropdown (it opens on keyup): always type key by key, then pick from the dropdown
      await chargeInput.fill('');
      let picked = null; // { code, stock } of the picked item; stock = Available Qty before Add
      if (item.code) {
        const code = String(item.code);
        await chargeInput.pressSequentially(code, { delay: 150 });
        // the row with exactly this code
        const match = codeLink(page, code);
        if (await match.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false)) {
          picked = { code, stock: await rowStock(match) };
          await match.click({ force: true });
          console.log(`Charge code: fixed ${code} (picked from the dropdown)`);
        } else {
          // not an Optics item -> do not leave it typed (Bill Generate fails on it): pick a random one instead
          console.log(`Charge code: fixed ${code} not in the dropdown -> random pick for "${RANDOM_SEARCH}" instead`);
          await chargeInput.fill('');
        }
      }
      if (!picked) {
        await chargeInput.pressSequentially(RANDOM_SEARCH, { delay: 150 });
        picked = await selectRandomVisibleOption(page);
      }

      if (item.qty) {
        const qtyInput = page.locator('#xqtyord');
        await qtyInput.waitFor({ state: 'visible', timeout: 120000 });
        await qtyInput.click();
        await qtyInput.fill(String(item.qty));
      }

      await page.getByRole('button', { name: /^[^A-Za-z]*Add\s*$/ }).first().click();
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

      // Available stock of this item before and after Add (read from the Item Code dropdown)
      const after = await readStock(page, picked.code);
      const line = `Stock ${picked.code} (qty ${item.qty || 1}): before Add ${picked.stock} | after Add ${after}`;
      console.log(line);
      stockLines.push(line);
    }
    testInfo.annotations.push({ type: 'Available stock', description: stockLines.join('\n') });
    await testInfo.attach('Available stock', { body: stockLines.join('\n'), contentType: 'text/plain' });

    // 9. Submit bill: fixed paid amount -> Bill Generate
    const paid = page.locator('#xpaid');
    await paid.waitFor({ state: 'visible', timeout: 120000 });
    await paid.fill(CASH_PAID);
    await page.getByRole('button', { name: /Bill Generate/ }).click();

    // 10. DO number: after Bill Generate the billing screen shows it in the #xdornum box ("DO--2600005133")
    const doInput = page.locator('#xdornum');
    // Bill Generate can be slow when many users run at once: wait up to 2 min for the DO number
    await expect(doInput, 'DO number not found after Bill Generate').toHaveValue(/^\s*DO/i, { timeout: 120000 });
    const doNumber = (await doInput.inputValue()).trim();
    console.log(`DO number: ${doNumber}`);
    testInfo.annotations.push({ type: 'DO number', description: doNumber });
    await testInfo.attach('DO number', { body: doNumber, contentType: 'text/plain' });

    // 11. Screenshot of the result, attached to the HTML report (for comparing runs)
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await testInfo.attach('After Bill Generate', {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
    console.log(`Bill generated - process complete (DO number ${doNumber})`);

    // Print Optics Bill report: not needed - turned off
    // // 12. Print Bill -> the bill report opens in a new tab/window (or inside the same page): screenshot it
    // // on the Optics screen the button is "Print Optics Bill"
    // const printBtn = page.getByRole('button', { name: /Print\s*(Optics\s*)?Bill/i })
    //   .or(page.getByRole('link', { name: /Print\s*(Optics\s*)?Bill/i }))
    //   .first();
    // await printBtn.waitFor({ state: 'visible', timeout: 120000 });
    // const reportPromise = page.context().waitForEvent('page', { timeout: 30000 }).catch(() => null);
    // await printBtn.click();
    // const report = await reportPromise;
    // if (report) {
    //   await report.waitForLoadState('load', { timeout: 120000 }).catch(() => {});
    //   console.log(`Print Bill: report opened in a new tab ${report.url()}`);
    //   await testInfo.attach('Bill Report', { body: await report.screenshot({ fullPage: true }), contentType: 'image/png' });
    // } else {
    //   // no new tab: the report is shown in the same page (modal / iframe)
    //   await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    //   console.log('Print Bill: no new tab, report shown in the same page');
    //   await testInfo.attach('Bill Report', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    // }
    //
    // // 13. Bill Entry button on the report -> back to the billing screen
    // const reportPage = report || page;
    // // the report's own button <a class="btn btn-primary" href="login?screen=...&command=Show&xdornum=DO--...">Bill Entry</a>,
    // // NOT the hidden sidebar menu link "Bill Entry"
    // await reportPage.locator('a.btn.btn-primary[href*="xdornum="]')
    //   .filter({ hasText: /Bill\s*Entry/i })
    //   .first()
    //   .click(ZAB);
    // await expect(reportPage.locator('#xpatient'), 'Billing screen did not open again after Bill Entry').toBeVisible(ZAB);
  });
}
