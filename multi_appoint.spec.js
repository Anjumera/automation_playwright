import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';

/* ------------------------------------------------------------------ */
/* CONFIG - loaded from JSON                                           */
/* ------------------------------------------------------------------ */
// Override the file with: DATA_FILE=path/to/other.json npx playwright test
const candidates = [
  process.env.DATA_FILE,
  typeof __dirname !== 'undefined' ? path.join(__dirname, 'multi_appoint.json') : null,
  path.join(process.cwd(), 'multi_appoint.json'),
].filter(Boolean);

const DATA_FILE = candidates.find((f) => fs.existsSync(f));
if (!DATA_FILE) {
  throw new Error('multi_appoint.json not found. Tried:\n' + candidates.join('\n'));
}

const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
const BASE_URL = data.baseUrl;

// One entry per login. Each user runs as its OWN test in its OWN browser, so
// `npx playwright test ... --workers=3` logs them all in at the same time.
// Old single-user JSON (userId / doctors / patients at the top level) still works.
const USERS = data.users && data.users.length
  ? data.users
  : [{ userId: data.userId, doctors: data.doctors, patients: data.patients }];

// Shows which JSON file was really loaded and how many users it has (= how many tests will run)
console.log(`Using data file: ${DATA_FILE}`);
console.log(`Users found in JSON: ${USERS.length} -> ${USERS.map((u) => u.userId).join(', ')}`);
if (!(data.users && data.users.length)) {
  console.log('NOTE: no "users" array in this JSON, so only 1 test will run. Add a "users" array to run several in parallel.');
}

// Per-user settings fall back to the top-level value, then to a default.
function userConfig(u, index) {
  const pick = (key, fallback) => u[key] ?? data[key] ?? fallback;
  // a search seed of "" would type nothing and never get suggestions: treat it as not set
  const pickSeed = (key, fallback) => [u[key], data[key], fallback].find((v) => v != null && String(v).trim() !== '');
  return {
    index,
    userId: String(u.userId),
    doctors: u.doctors || (u.doctor ? [u.doctor] : []), // empty -> random doctor from dropdown
    patients: u.patients || [],                          // "" entries -> random patient
    randomPatientCount: pick('randomPatientCount', 3),
    paidAmount: String(pick('paidAmount', '')),
    randomDoctorSeed: pickSeed('randomDoctorSeed', '600'),
    randomPatientSeed: pickSeed('randomPatientSeed', '102'),
  };
}

// When a patient is skipped (already booked today, etc.) a random patient is queued in
// its place so the run still reaches the wanted number of bookings.
const REPLACE_SKIPPED = data.replaceSkippedWithRandom !== false;
const MAX_REPLACEMENTS = data.maxReplacements ?? 6;

// Page messages that mean "this patient/slot cannot be booked" -> skip to the next patient.
const DEFAULT_SKIP_ON = [
  'already',
  'same day',
  'not allowed',
  'cannot',
  "can't",
  'duplicate',
  'only allowed for open slot', // slot was taken by another user (same doctor)
  'should be open or booked',   // slot is no longer open
];
const SKIP_ON = [...DEFAULT_SKIP_ON, ...(data.skipOnMessages || [])].map((x) => new RegExp(x, 'i'));
/*
// Timeouts (change them in the JSON, no code edit needed)
//   testTimeoutMinutes : whole test for one user            (default 8)
//   actionTimeoutMs    : every click / fill / wait on page   (default 20000)
//   stepTimeoutMs      : wait for Booked / Confirmed buttons (default 5000)
const TEST_TIMEOUT = (data.testTimeoutMinutes ?? 8) * 60_000;
const ACTION_TIMEOUT = data.actionTimeoutMs ?? 20000;
const STEP_TIMEOUT = data.stepTimeoutMs ?? 5000;
*/

// Timeouts (change them in the JSON, no code edit needed)
//   testTimeoutMinutes : whole test for one user            (default 20)
//   actionTimeoutMs    : every click / fill / wait on page   (default 300000 = 5 min)
//   stepTimeoutMs      : wait for Booked / Confirmed buttons (default 120000 = 2 min)
const TEST_TIMEOUT = (data.testTimeoutMinutes ?? 20) * 60_000;
const ACTION_TIMEOUT = data.actionTimeoutMs ?? 300000;
const STEP_TIMEOUT = data.stepTimeoutMs ?? 120000;


// Every user gets its own worker when run with --workers=N
test.describe.configure({ mode: 'parallel' });

/* ------------------------------------------------------------------ */
/* HELPERS                                                             */
/* ------------------------------------------------------------------ */
const pickRandom = (items) => items[Math.floor(Math.random() * items.length)];
const escapeRegex = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Every log line is prefixed with the user, so parallel output stays readable.
const L = (page, ...args) => console.log(`[${page.__tag || '-'}]`, ...args);

/**
 * Types text into an autocomplete box, waits for suggestions that were NOT on the page before
 * typing, and clicks one. With preferText it clicks the suggestion containing that text,
 * otherwise a random one that is not in `exclude`. Returns the clicked suggestion's text,
 * or null if none appeared.
 */
async function typeAndPickSuggestion(page, input, text, preferText, exclude = new Set()) {
  const selectors = ['a:visible', 'li:visible'];
  const before = {};
  for (const sel of selectors) {
    before[sel] = new Set((await page.locator(sel).allInnerTexts()).map((t) => t.trim()));
  }

  await input.click();
  await input.fill('');
  await input.pressSequentially(text, { delay: 80 });

  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    for (const sel of selectors) {
      const loc = page.locator(sel);
      const texts = (await loc.allInnerTexts()).map((t) => t.trim());
      const fresh = texts
        .map((t, i) => i)
        .filter(
          (i) =>
            texts[i] &&
            texts[i].length < 200 &&
            !before[sel].has(texts[i]) &&
            (preferText || !exclude.has(texts[i])), // random pick never repeats a tried patient
        );
      if (!fresh.length) continue;
      const idx = preferText
        ? fresh.find((i) => texts[i].includes(preferText))
        : pickRandom(fresh);
      if (idx !== undefined) {
        await loc.nth(idx).click();
        return texts[idx];
      }
    }
    await page.waitForTimeout(300);
  }
  return null;
}

/** Finds a visible element in the main page or any iframe; prints debug info if missing. */
async function locateAnywhere(page, selector, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const loc = frame.locator(selector);
      if ((await loc.count()) && (await loc.first().isVisible().catch(() => false))) {
        return loc.first();
      }
    }
    await page.waitForTimeout(300);
  }
  L(page, `--- DEBUG: ${selector} not found ---`);
  L(page, 'frames:', page.frames().map((f) => f.url()));
  const messages = await page
    .locator('.modal:visible, .alert:visible, [role=alert]:visible, .toast:visible')
    .allInnerTexts()
    .catch(() => []);
  L(page, 'visible messages/popups:', messages.map((m) => m.trim()));
  const shot = `debug-missing-element-${page.__tag}.png`;
  await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
  L(page, `screenshot saved: ${shot}`);
  throw new Error(`Could not find ${selector} on the page or in any frame`);
}

/** Picks the doctor. `forced` re-selects the same doctor (used when the form had to be reset). */
async function selectDoctor(page, cfg, forced) {
  const doctorBox = page.getByRole('textbox', { name: 'Doctor' });
  if (cfg.doctors.length) {
    const doctor = forced || pickRandom(cfg.doctors);
    await doctorBox.click();
    await doctorBox.fill('');
    await doctorBox.pressSequentially(doctor, { delay: 120 });

    const suggestion = page.locator('a:visible').filter({ hasText: doctor }).first();
    try {
      await suggestion.waitFor({ state: 'visible', timeout: 10000 });
      await suggestion.click();
    } catch {
      L(page, 'Suggestion link not found, selecting with keyboard instead');
      await doctorBox.press('ArrowDown');
      await doctorBox.press('Enter');
    }
    return doctor;
  }
  const prefer = forced ? forced.split(/\s+/)[0] : undefined;
  const picked = await typeAndPickSuggestion(page, doctorBox, cfg.randomDoctorSeed, prefer);
  if (!picked) {
    throw new Error(
      `No doctor suggestions appeared after typing "${cfg.randomDoctorSeed}" (set randomDoctorSeed in the JSON)`,
    );
  }
  return picked;
}

/** Prints what the page actually shows, to help fix selectors when no open slot is found. */
async function dumpTables(page) {
  L(page, '--- DEBUG: no "Open" cell found ---');
  L(page, `frames on page: ${page.frames().length}`);
  const headers = await page.locator('th:visible').allInnerTexts();
  L(page, 'visible headers:', headers.map((h) => h.trim()).filter(Boolean));
  const statuses = await page.locator('td:visible').allInnerTexts();
  const uniq = [...new Set(statuses.map((t) => t.trim()).filter((t) => t && t.length < 20))];
  L(page, 'short cell values seen:', uniq.slice(0, 30));
}

/**
 * Returns { row, slotLabel } for the first real open slot, or null.
 * - skips legend/header cells that merely say "Open" (they have no slot link)
 * - skips slots in skipLabels (already booked in this run)
 */
async function findOpenSlotRow(page, skipLabels = new Set(), dump = true) {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.locator('td:visible').first().waitFor({ timeout: 10000 }).catch(() => {});

  const openCells = page.locator('td:visible').filter({ hasText: /^\s*open\s*$/i });
  const n = await openCells.count();
  for (let i = 0; i < n; i++) {
    const row = openCells.nth(i).locator('xpath=ancestor::tr[1]');
    const links = row.locator('a:visible');
    if (!(await links.count())) continue;
    const slotLabel = (await links.first().innerText()).trim();
    if (!slotLabel || /^open$/i.test(slotLabel)) continue;
    if (skipLabels.has(slotLabel)) continue;
    return { row, slotLabel };
  }
  if (dump) await dumpTables(page);
  return null;
}

async function fillPatient(page, cfg, patient, triedPatients) {
  const box = page.getByRole('textbox', { name: 'Patient ID/ Name *' });
  if (patient) {
    const picked = await typeAndPickSuggestion(page, box, patient, patient);
    if (!picked) {
      L(page, '(no suggestion list appeared - keeping the typed patient ID)');
      await box.press('Tab');
    }
    return patient;
  }
  const picked = await typeAndPickSuggestion(page, box, cfg.randomPatientSeed, undefined, triedPatients);
  if (!picked) {
    throw new Error(
      `No new patient suggestions appeared after typing "${cfg.randomPatientSeed}" (set randomPatientSeed in the JSON)`,
    );
  }
  return picked;
}

/** Waits for the page to finish its network calls after an action. */
async function settle(page) {
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(500);
}

/** Runs one action, logs it, and waits for the page to settle before the next one. */
async function step(page, name, action) {
  L(page, `  • ${name}`);
  await action();
  await settle(page);
}

/* ---------- warning detection (native alert()s and on-page popups) ---------- */
// Native dialogs are collected per page (page.__dialogs), so parallel users never mix messages.
const WARNING_SELECTOR = [
  '[role=alert]',
  '[role=dialog]',
  '.modal',
  '.swal2-popup',
  '.swal-modal',
  '.toast',
  '#toast-container',
  '.toastr',
  '.alert',
  '.noty_bar',
  '.ui-dialog',
  '.jconfirm-box',
  '.bootbox',
]
  .map((x) => x + ':visible')
  .join(', ');

async function visibleWarningTexts(page) {
  const texts = await page.locator(WARNING_SELECTOR).allInnerTexts().catch(() => []);
  return texts.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

async function snapshotWarnings(page) {
  page.__dialogs.length = 0;
  return new Set(await visibleWarningTexts(page));
}

async function newWarning(page, baseline) {
  const parts = page.__dialogs.splice(0);
  for (const t of await visibleWarningTexts(page)) {
    if (!baseline.has(t)) parts.push(t);
  }
  return parts.length ? parts.join(' | ') : null;
}

/** Closes any popup that is open. */
async function closePopups(page) {
  const closer = page
    .locator(
      [
        '.swal2-confirm:visible',
        '.swal-button--confirm:visible',
        '.jconfirm-buttons button:visible',
        '.ui-dialog-buttonset button:visible',
        '.modal:visible button:has-text("OK")',
        '.modal:visible button:has-text("Close")',
        '.modal:visible .close',
      ].join(', '),
    )
    .first();
  if (await closer.count()) await closer.click().catch(() => {});
}

/**
 * Brings the slot list back and returns the first open slot.
 * 1) close popups + click Show
 * 2) if the list still is not there: click Clear, select the same doctor again, click Show
 */
async function recoverSlotList(page, cfg, doctor, skipLabels) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    await closePopups(page);
    await page.getByRole('button', { name: /Show/ }).first().click({ timeout: 5000 }).catch(() => {});
    await settle(page);
    const found = await findOpenSlotRow(page, skipLabels, false);
    if (found) return found;

    L(page, `↻ slot list not visible (try ${attempt}) - resetting form and re-selecting doctor`);
    await page.getByRole('button', { name: /^\s*Clear\s*$/i }).first().click({ timeout: 5000 }).catch(() => {});
    await settle(page);
    await selectDoctor(page, cfg, doctor).catch((e) =>
      L(page, 'doctor re-select failed:', String(e.message).split('\n')[0]),
    );
    await page.getByRole('button', { name: /Show/ }).first().click({ timeout: 5000 }).catch(() => {});
    await settle(page);
    const again = await findOpenSlotRow(page, skipLabels, false);
    if (again) return again;
  }
  await dumpTables(page);
  return null;
}

/* ---------- invoice number ---------- */
/**
 * Reads the invoice number shown after "Bill Generate" / saving the appointment.
 * Looks (in every frame) for: 1) a value next to the "Invoice No:" label,
 * 2) an input whose id/name mentions "invoice", 3) "Collection Detail :XX--123" text.
 */
async function readInvoiceNo(page, timeout = 6000) {
  const deadline = Date.now() + timeout;
  do {
    for (const frame of page.frames()) {
      const found = await frame
        .evaluate(() => {
          const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
          const good = (v) => v && v.length < 40 && /\d/.test(v) && !/:$/.test(v);

          const labels = [...document.querySelectorAll('label,td,th,span,div,b,strong')].filter(
            (el) => el.children.length === 0 && /^invoice\s*(no|number)\.?\s*:?$/i.test(clean(el.textContent)),
          );
          for (const label of labels) {
            let node = label;
            for (let up = 0; up < 3 && node; up++, node = node.parentElement) {
              const sib = node.nextElementSibling;
              if (!sib) continue;
              const inp = sib.matches('input,textarea') ? sib : sib.querySelector('input,textarea');
              const v = clean(inp ? inp.value : sib.textContent);
              if (good(v)) return { value: v, src: 'Invoice No field' };
            }
          }
          for (const el of document.querySelectorAll('input,textarea')) {
            if (/invoice/i.test(`${el.id} ${el.name} ${el.placeholder}`) && good(clean(el.value))) {
              return { value: clean(el.value), src: `input ${el.id || el.name}` };
            }
          }
          const m = (document.body.innerText || '').match(/Collection Detail\s*:\s*([A-Za-z0-9-]+)/);
          if (m) return { value: m[1], src: 'Collection Detail' };
          return null;
        })
        .catch(() => null);
      if (found) return found;
    }
    await page.waitForTimeout(300);
  } while (Date.now() < deadline);
  return null;
}

/**
 * One full booking attempt for ONE patient:
 * select open slot -> patient -> Booked -> select slot again -> Confirmed
 * -> Bill Entry -> pay -> Bill Generate (invoice no.) -> Appointment (save).
 *
 * If the page refuses this patient (e.g. "already had an appointment on the same day"),
 * the attempt is reported as skipped. If the slot was not yet booked, it is NOT marked as
 * used, so the next patient is tried on the same slot.
 */
async function bookOneAppointment(page, cfg, patient, doctor, skipLabels, triedPatients) {
  let found = await findOpenSlotRow(page, skipLabels, false);
  if (!found) found = await recoverSlotList(page, cfg, doctor, skipLabels);
  if (!found) return { booked: false, reason: 'No open slot left' };

  const { row, slotLabel } = found;
  const links = row.locator('a:visible');
  L(page, `🕒 Open slot found: ${slotLabel}`);

  const slotLink = () =>
    page
      .locator('td a:visible')
      .filter({ hasText: new RegExp('^\\s*' + escapeRegex(slotLabel) + '\\s*$') })
      .first();

  let patientUsed = patient || '(random)';
  let invoiceNo = null;
  let bookedClicked = false; // once true, the slot is no longer a plain "Open" slot
  const messages = [];
  const baseline = await snapshotWarnings(page);

  const readMessages = async () => {
    const w = await newWarning(page, baseline);
    if (!w) return null;
    if (!messages.includes(w)) {
      messages.push(w);
      L(page, `ℹ Page message: ${w}`);
    }
    return SKIP_ON.some((re) => re.test(w)) ? w : null;
  };

  const skip = async (why) => {
    L(page, `⚠ Skipping patient ${patientUsed}: ${why}`);
    L(page, '→ going to the next patient');
    await recoverSlotList(page, cfg, doctor, skipLabels).catch(() => {});
    return {
      booked: false,
      skipped: true,
      reason: why,
      slotLabel,
      patientUsed,
      slotConsumed: bookedClicked,
    };
  };

  try {
    await step(page, `Select slot ${slotLabel}`, () => links.first().click());

    await step(page, 'Enter patient', async () => {
      patientUsed = await fillPatient(page, cfg, patient, triedPatients);
      triedPatients.add(patientUsed);
    });
    L(page, `🧑 Patient picked: ${patientUsed} (${patient ? 'from JSON' : 'random from dropdown'})`);
    let hit = await readMessages();
    if (hit) return await skip(hit);

    const bookedBtn = page.locator('#Booked');
    try {
      await expect(bookedBtn).toBeEnabled({ timeout: STEP_TIMEOUT });
    } catch {
      await readMessages();
      return await skip(messages.join(' | ') || 'Booked button stayed disabled');
    }
    await step(page, 'Click Booked', () => bookedBtn.click());
    bookedClicked = true;
    hit = await readMessages();
    if (hit) return await skip(hit);

    await step(page, `Select booked slot ${slotLabel} to confirm`, () => slotLink().click());
    try {
      await expect(page.locator('#Confirmed')).toBeEnabled({ timeout: STEP_TIMEOUT });
    } catch {
      await readMessages();
      return await skip(messages.join(' | ') || 'Booking did not go through (Confirmed stayed disabled)');
    }
    await step(page, 'Click Confirmed', () => page.locator('#Confirmed').click());
    hit = await readMessages();
    if (hit) return await skip(hit);

    await step(page, 'Open Bill Entry', () => page.locator('[id="Bill Entry"]').click());
    hit = await readMessages();
    if (hit) return await skip(hit);

    await step(page, `Enter paid amount ${cfg.paidAmount}`, async () => {
      const paid = await locateAnywhere(page, '#xpaid');
      await paid.click();
      await paid.fill(cfg.paidAmount);
    });
    await step(page, 'Click Bill Generate', async () =>
      (await locateAnywhere(page, 'text=Bill Generate')).click(),
    );

    const inv1 = await readInvoiceNo(page, 4000);
    if (inv1) {
      invoiceNo = inv1.value;
      L(page, `🧾 Invoice No: ${invoiceNo}  (from ${inv1.src})`);
    }

    await step(page, 'Click Appointment (save)', () =>
      page.getByRole('button', { name: 'Appointment' }).click(),
    );
    hit = await readMessages();
    if (hit) return await skip(hit);

    if (!invoiceNo) {
      const inv2 = await readInvoiceNo(page, 4000);
      if (inv2) {
        invoiceNo = inv2.value;
        L(page, `🧾 Invoice No: ${invoiceNo}  (from ${inv2.src})`);
      } else {
        L(page, '🧾 Invoice No: not found on the page (check the Invoice No field selector)');
      }
    }
  } catch (err) {
    await readMessages();
    return await skip(messages.join(' | ') || `Step failed: ${String(err.message).split('\n')[0]}`);
  }

  return { booked: true, slotLabel, patientUsed, invoiceNo: invoiceNo || '-' };
}

/* ------------------------------------------------------------------ */
/* TESTS - one per user in the JSON, run in parallel with --workers=N  */
/* ------------------------------------------------------------------ */
USERS.forEach((u, index) => {
  const cfg = userConfig(u, index);

  // Your playwright.config projects only run tests whose title contains @chromium / @chrome /
  // @edge / @firefox / @webkit, so every test gets one of those tags. Default: @chromium.
  // Pick another per user with "browser": "edge" in the JSON (or one top-level "browser").
  const browserTag = String(u.browser || data.browser || 'chromium').replace(/^@/, '');

  test(`user ${cfg.userId}: login, pick doctor, book multiple open slots @${browserTag}`, async ({ page }) => {
    test.setTimeout(TEST_TIMEOUT);
    page.setDefaultTimeout(ACTION_TIMEOUT);

    page.__tag = cfg.userId;
    page.__dialogs = [];

    // native alert()/confirm() popups are not in the page HTML - capture and accept them
    page.on('dialog', async (dialog) => {
      page.__dialogs.push(dialog.message());
      await dialog.accept().catch(() => {});
    });

    // ---- login (this user) ----
    await page.goto(BASE_URL);
    await page.getByRole('textbox', { name: 'Enter User ID' }).fill(cfg.userId);
    await page.getByRole('button', { name: 'LOGIN' }).click();
    // a wrong user ID just leaves the login form on screen: fail after 60 s instead of the 5 min action timeout
    const hospital = page.getByRole('link', { name: 'Bangladesh Eye Hospital &' });
    if (!(await hospital.waitFor({ state: 'visible', timeout: 60000 }).then(() => true).catch(() => false))) {
      throw new Error(`Login failed for user "${cfg.userId}" (still on the login page after 60 s) - check the userId in the JSON`);
    }
    await hospital.click();

    // ---- navigate to OPD Appointment ----
    L(page, 'Opening main menu...');
    await page.getByTitle('Main Menu').locator('i').click();

    const opdMenu = page.locator('a:visible').filter({ hasText: /^[^A-Za-z]*OPD\s*$/ }).first();
    await opdMenu.waitFor({ state: 'visible', timeout: 15000 });
    L(page, 'Clicking OPD...');
    await opdMenu.click();

    const opdAppt = page
      .locator('a:visible')
      .filter({ hasText: /^[^A-Za-z]*OPD Appointment\s*$/ })
      .first();
    await opdAppt.waitFor({ state: 'visible', timeout: 15000 });
    L(page, 'Clicking OPD Appointment...');
    await opdAppt.click();

    // ---- doctor ----
    const doctor = await selectDoctor(page, cfg);
    L(page, `👤 Doctor picked: ${doctor} (${cfg.doctors.length ? 'from JSON' : 'random from dropdown'})`);
    await page.getByRole('button', { name: /Show/ }).click();
    await settle(page);

    // ---- patients to book ("" = random patient) ----
    const queue = (cfg.patients.length
      ? cfg.patients
      : Array.from({ length: cfg.randomPatientCount }, () => '')
    ).map((p) => String(p || '').trim());
    const target = queue.length;

    const results = [];
    const usedSlots = new Set();
    const triedPatients = new Set();
    let replacements = 0;
    let no = 0;

    while (queue.length) {
      const patient = queue.shift();
      no++;
      L(page, `▶ Attempt #${no}`);
      const result = await bookOneAppointment(page, cfg, patient, doctor, usedSlots, triedPatients);

      if (result.booked) {
        L(page, `✅ Booked: patient ${result.patientUsed} @ slot ${result.slotLabel} | invoice ${result.invoiceNo}`);
        usedSlots.add(result.slotLabel);
        results.push({
          no,
          user: cfg.userId,
          doctor,
          patient: result.patientUsed,
          slot: result.slotLabel,
          invoice: result.invoiceNo,
          status: 'BOOKED',
        });
        await page.getByRole('button', { name: /Show/ }).first().click().catch(() => {});
        await settle(page);
        L(page, '↻ List refreshed, moving to next appointment');
        continue;
      }

      if (result.skipped) {
        if (result.slotConsumed) usedSlots.add(result.slotLabel);
        results.push({
          no,
          user: cfg.userId,
          doctor,
          patient: result.patientUsed,
          slot: result.slotLabel,
          invoice: '-',
          status: ('SKIPPED: ' + result.reason).slice(0, 90),
        });
        if (REPLACE_SKIPPED && replacements < MAX_REPLACEMENTS) {
          replacements++;
          queue.push('');
          L(page, `➕ Queued a random replacement patient (${replacements}/${MAX_REPLACEMENTS})`);
        }
        continue;
      }

      L(page, `⚠ ${result.reason} - stopping`);
      results.push({
        no,
        user: cfg.userId,
        doctor,
        patient: patient || '(random)',
        slot: '-',
        invoice: '-',
        status: 'NOT BOOKED',
      });
      break;
    }

    const bookedCount = results.filter((r) => r.status === 'BOOKED').length;

    // Put the results into the HTML report: one annotation per booking + the full table as an attachment
    for (const r of results) {
      test.info().annotations.push({
        type: r.status === 'BOOKED' ? 'booked' : 'not-booked',
        description: `patient ${r.patient} | slot ${r.slot} | invoice ${r.invoice} | ${r.status}`,
      });
    }
    await test.info().attach(`booking-summary-${cfg.userId}.json`, {
      body: JSON.stringify(results, null, 2),
      contentType: 'application/json',
    });

    console.log(`\n===== SUMMARY for user ${cfg.userId} (doctor ${doctor}) =====`);
    console.table(results);
    console.log(`[${cfg.userId}] Booked ${bookedCount} of ${target} wanted appointments`);

    expect(bookedCount).toBeGreaterThan(0);
  });
});