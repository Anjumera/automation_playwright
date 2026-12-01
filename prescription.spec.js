// OPD Prescription - multi-user workflow
//
//  1. EVERY user in prescription.json is its own test (own worker, own browser), so the result reads e.g. "7 passed, 1 failed".
//     With --workers >= number of users they all start together.
//  2. Each user opens the first patient whose Current Status is "Waiting" in Today's Attended Patient List
//     (or the user's own "caseNo" if given). A new case gets its history saved first (unlocks PRESCRIPTION).
//  3. Medicine / Diagnosis / Investigation / Surgical / Injection are picked RANDOMLY from the options the SERVER
//     offers in each lookup list (nothing is taken from a code list in the JSON). "random.<section>.count" = how many
//     of each; everything else (dose, eye, advice, referral, followup ...) is fixed from the JSON.
//  4. Print tab: View Prescription + Prescription Without Optics are opened, screenshotted and closed.
//     Fixed data (case history, GLAUCOMA / LID / LASIK, dose, advice, referral, followup ...) = the values of the raw process.
//     Order as in the raw process: case history -> GLAUCOMA -> LID -> LASIK -> PRESCRIPTION.
//  5. COMPLETED is pressed and verified (status "Completed" in the list; case page "View Prescription" when shown).
//  6. The final report is opened from the list, screenshotted and closed.
//  7. Per-user result -> test-results/rx-results/<userId>.json, merged into rx-summary.json.
//
// Run (--workers = number of users, so all users start together; the config default is 3):
//   npx playwright test BEH_automation/prescription.spec.js --project=chromium --workers=8
// Options (PowerShell):  $env:RX_USERS="600099,600098"   $env:RX_SEED="12345"   $env:RX_HEADLESS="1"   $env:RX_SLOWMO="300"

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const DATA_FILE = 'prescription.json';

const dataPath = [
  path.join(__dirname, DATA_FILE),
  path.join(process.cwd(), DATA_FILE),
].find((p) => fs.existsSync(p));

if (!dataPath) throw new Error(`${DATA_FILE} not found (tests folder or project root)`);
const data = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));

// Run only some users, e.g.  $env:RX_USERS="600099,600098"
const ONLY = (process.env.RX_USERS || '').split(',').map((u) => u.trim()).filter(Boolean);
const users = (data.users || [])
  .filter((u) => !ONLY.length || ONLY.includes(u.id));
if (!users.length) throw new Error('No users found in prescription.json ("users")');

// Time limits: one action/wait 5 min (RX_ACTION_TIMEOUT_SEC), one user's whole workflow 20 min
const ACTION_TIMEOUT = Number(process.env.RX_ACTION_TIMEOUT_SEC ?? 300) * 1000;
const USER_TIMEOUT = 20 * 60 * 1000;
const ZAB = { timeout: ACTION_TIMEOUT };

// networkidle can take forever on pages that poll: wait at most a few seconds, never fail
// ---- Pace: default "human" (types char by char, short think-pauses). RX_PACE=fast = old instant behaviour.
// Tune with RX_TYPE_MS (avg ms per key, default 110) and RX_THINK_MS (avg pause between fields/steps, default 1200).
const HUMAN = (process.env.RX_PACE || 'human') !== 'fast';
const TYPE_MS = Number(process.env.RX_TYPE_MS ?? 110);
const THINK_MS = Number(process.env.RX_THINK_MS ?? 1200);
const rand = (a, b) => a + Math.random() * (b - a);
const keyDelay = () => (HUMAN ? Math.round(rand(TYPE_MS * 0.6, TYPE_MS * 1.5)) : 40);
const think = (f = 1) => (HUMAN ? new Promise((r) => setTimeout(r, Math.round(rand(THINK_MS * 0.5, THINK_MS * 1.5) * f))) : Promise.resolve());
// type like a person: look at the field, click, clear, type key by key, short pause after
async function hfill(loc, value, opts = {}) {
  const v = String(value);
  if (!HUMAN) return loc.fill(v, opts);
  await think(0.4);
  // A click on a field that is covered (dropdown, popup, animation) used to retry for the whole action timeout and
  // then be ignored = a silent 60 s freeze. Try briefly, then focus the field directly and carry on.
  const clicked = await loc.click({ timeout: 4000 }).then(() => true, () => false);
  if (!clicked) {
    await loc.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
    await loc.focus({ timeout: 4000 }).catch(() => {});
  }
  await loc.fill('', opts);
  if (v) await loc.pressSequentially(v, { delay: keyDelay() });
  await think(0.3);
}

const settle = (page, ms = 4000) => page.waitForLoadState('networkidle', { timeout: ms }).catch(() => {});

test.use({
  headless: process.env.RX_HEADLESS === '1',
  viewport: { width: 1366, height: 768 },
  launchOptions: { slowMo: Number(process.env.RX_SLOWMO ?? ((process.env.RX_PACE || 'human') === 'fast' ? 0 : 250)) },
});

// Tab buttons on the prescription popup (Medications lives in the popup frame itself, the others in their own iframe)
const TABS = { diagnosis: 2, investigation: 3, surgical: 4, injection: 9, advice: 5, referral: 6, followup: 7, print: 8 };

const RESULT_DIR = path.join(process.cwd(), 'test-results', 'rx-results');
fs.mkdirSync(RESULT_DIR, { recursive: true });

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Seeded random so a failed run can be repeated:  $env:RX_SEED="12345"
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Text typed into a lookup box only to make the server open its list. The item itself is NOT taken from the JSON:
// it is chosen at random from whatever the server returns. Optional "search": ["9A","90"] in the JSON narrows the term.
function searchTerm(cfg, attempt, rng) {
  if (cfg.search?.length) return String(cfg.search[Math.floor(rng() * cfg.search.length)]);
  // the server lists options only from 2 characters on, so always type 2 digits
  return String(1 + Math.floor(rng() * 9)) + String(Math.floor(rng() * 10));
}

// Lookup field (Medicine / Diagnosis / Investigation / Surgical / Injection Code, Doctor):
// type the code, then click exactly that code in the list that opens under the field.
async function pickLookup(frame, field, code) {
  const box = frame.locator(`#${field}`);
  await box.click(ZAB);
  await box.fill('');
  await box.pressSequentially(String(code), { delay: keyDelay() });
  await frame.locator(`#search${field} a`, { hasText: new RegExp(`^\\s*${escapeRegex(code)}\\s*$`) }).click(ZAB);
  await expect(box).toHaveValue(String(code));
}

// Random lookup: open the server's list (search), read every option it returns, click one at random.
// Codes already used in this run, or already listed for the case, are skipped. Returns the chosen code.
async function pickRandomLookup(frame, field, cfg, rng, used) {
  const box = frame.locator(`#${field}`);
  const links = frame.locator(`#search${field} a`);
  const existing = (await frame.locator('#oneListTable tbody, #twoListTable tbody').allInnerTexts().catch(() => [])).join('\n');

  for (let attempt = 1; attempt <= 8; attempt++) {
    const term = searchTerm(cfg, attempt, rng);
    await box.click(ZAB);
    await box.fill('');
    await box.pressSequentially(term, { delay: keyDelay() });

    const shown = await links.first().waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false);
    if (!shown) continue; // nothing for this term -> try another

    // wait until the list stops changing (results arrive from the server)
    let n = await links.count();
    for (let i = 0, same = 0; i < 20 && same < 2; i++) {
      await sleep(150);
      const m = await links.count();
      same = m === n ? same + 1 : 0;
      n = m;
    }

    const texts = (await links.allInnerTexts()).map((t) => t.trim());
    const free = texts
      .map((t, i) => ({ code: t.split(/\s+/)[0], i }))
      .filter((o) => o.code && !used.has(o.code) && !existing.includes(o.code));
    if (!free.length) continue;

    const pick = free[Math.floor(rng() * free.length)];
    await links.nth(pick.i).click(ZAB);
    await expect(box).toHaveValue(new RegExp(escapeRegex(pick.code)));
    used.add(pick.code);
    console.log(`  ? ${field}: "${term}" gave ${texts.length} option(s), picked ${pick.code}`);
    return pick.code;
  }
  throw new Error(`No selectable option found on the server for ${field}`);
}

async function selectIf(frame, field, value) {
  if (value !== undefined && value !== '') await frame.locator(`#${field}`).selectOption(value);
}

async function fillIf(frame, field, value) {
  if (value !== undefined) await hfill(frame.locator(`#${field}`), value);
}

// ADD submits the form and reloads the frame; the line is saved when one more row with `key` shows in the list
async function addAndCheck(frame, key, label, ctx = {}) {
  const all = frame.locator(
    '#oneListTable tbody tr, #twoListTable tbody tr, table[id*="List"] tbody tr, table.dataTable tbody tr',
  );
  // with a key: count the rows showing it. Without a key: count the real rows (an empty list shows one "No data" row)
  const rows =
    key === undefined || key === ''
      ? all.filter({ hasNotText: /no data|no record|nothing found|no entries|empty/i })
      : all.filter({ hasText: String(key) });
  const before = await rows.count();
  // Re-run on the same case (it stays "Waiting" until COMPLETED): the line is already saved, the server will not
  // add it a second time -> nothing to add, carry on.
  if (before > 0) {
    console.log(`  = ${label}: already in the list (${before} row(s)) - skipped Add`);
    if (ctx.warn) ctx.warn({ label, kind: 'info', text: 'already in list, Add skipped' });
    return;
  }
  try {
    await guarded(ctx, label, {
      frame,
      fields: frame.locator('input:not([type=hidden]), textarea, select'),
      fillAll: true, // warning but nothing marked required -> write something in every empty field
      action: async () => { await think(); await frame.locator('#Add').click(ZAB); },
      done: async () => (await rows.count()) === before + 1,
      failText: 'not added',
    });
  } catch (e) {
    const now = await all.allInnerTexts().catch(() => []);
    console.log(`  ! ${label}: list after Add (${now.length} row(s)): ${JSON.stringify(now.map((t) => t.replace(/\s+/g, ' ').trim()))}`);
    throw e;
  }
  console.log(`  + ${label}`);
}

async function openTab(rx, n, firstField) {
  await rx.locator(`#nav-detail-tab${n}`).click(ZAB);
  const frame = rx.frameLocator(`#iframedetailscreen${n}`);
  await expect(frame.locator(`#${firstField}`)).toBeVisible(ZAB);
  return frame;
}

// Case page history form ("history" in JSON: field id -> value; "optics": Yes/No).
// The sidebar (PRESCRIPTION too) stays locked until this history is saved once for the case.
async function saveCaseHistory(page, history, ctx) {
  for (const [id, value] of Object.entries(history)) {
    if (id === 'optics') continue;
    const any = page.locator(`#${id}`).first();
    const info = await any.evaluate((el) => ({ tag: el.tagName, type: el.type }));
    if (info.type === 'checkbox') { // e.g. unifocal_txt, bluecut_txt: true = tick
      if (value) await any.check({ force: true, ...ZAB });
      else await any.uncheck({ force: true, ...ZAB });
      continue;
    }
    const field = page.locator(`#${id}`).filter({ visible: true }).first(); // some ids exist twice on the page
    if (info.tag === 'SELECT') await field.selectOption(String(value));
    else await hfill(field, value);
  }
  await page.locator(`#optics_${(history.optics || 'No').toLowerCase()}`).check();
  const prescriptionBtn = page.locator('.modal-trigger.prescription');
  await guarded(ctx, 'Case history save', {
    fields: page.locator('input:not([type=hidden]), textarea, select'), // only fields marked required get random text
    minWait: 1000,
    fatal: false,
    action: async () => {
      await page.locator('#main_save').click(ZAB);
      await page.locator('.swal2-popup').getByRole('button', { name: 'Save', exact: true }).click({ timeout: 15000 }).catch(() => {});
    },
    done: async () => !/locked/.test((await prescriptionBtn.getAttribute('class')) || ''),
  });
  await expect(prescriptionBtn, 'Case history not saved: PRESCRIPTION still locked').not.toHaveClass(/locked/, ZAB);
  console.log('  + Case history saved');
}

// A form/popup left open would block the next sidebar button: close it
async function closeOpenModals(page) {
  const modal = page.locator('.modal.show').first();
  if (!(await modal.isVisible().catch(() => false))) return;
  const closeBtn = modal.locator('[data-dismiss="modal"], [data-bs-dismiss="modal"], button.close, .btn-close').first();
  if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click({ timeout: 10000 }).catch(() => {});
  else await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
}

// Close one specific modal without hanging for 2 minutes: try the usual close controls with a short timeout each,
// then Escape, then hide it with Bootstrap / plain DOM as a last resort. Never throws; returns true when it is hidden.
async function closeModalRobust(page, modal) {
  const hidden = () => modal.isHidden().catch(() => true);
  if (await hidden()) return true;
  const closers = [
    modal.locator('[data-dismiss="modal"], [data-bs-dismiss="modal"]'),
    modal.locator('button.close, .btn-close, .close'),
    modal.getByRole('button', { name: /^(×|x|close)$/i }),
    modal.getByLabel(/close/i),
    modal.getByText(/^\s*(×|close)\s*$/i),
  ];
  for (const c of closers) {
    const el = c.first();
    if (!(await el.isVisible().catch(() => false))) continue;
    await el.click({ timeout: 5000 }).catch(() => el.click({ force: true, timeout: 5000 }).catch(() => {}));
    if (await modal.waitFor({ state: 'hidden', timeout: 5000 }).then(() => true, () => false)) return true;
  }
  await page.keyboard.press('Escape').catch(() => {});
  if (await modal.waitFor({ state: 'hidden', timeout: 3000 }).then(() => true, () => false)) return true;
  // last resort: hide it in the page itself
  await modal
    .evaluate((el) => {
      try { if (window.jQuery) window.jQuery(el).modal('hide'); } catch (e) { /* ignore */ }
      el.classList.remove('show');
      el.style.display = 'none';
      el.setAttribute('aria-hidden', 'true');
      document.body.classList.remove('modal-open');
      document.body.style.removeProperty('padding-right');
      document.querySelectorAll('.modal-backdrop').forEach((b) => b.remove());
    })
    .catch(() => {});
  return hidden();
}

// Click the case page "Exit" button (button, link or plain text) and wait for the list to come back.
async function clickExit(page) {
  await closeOpenModals(page);
  const candidates = [
    page.getByRole('button', { name: /^\s*Exit\s*$/i }),
    page.getByRole('link', { name: /^\s*Exit\s*$/i }),
    page.locator('a, button, input[type=button], input[type=submit]').filter({ hasText: /^\s*Exit\s*$/i }),
    page.locator('input[value="Exit" i]'),
    page.getByText(/^\s*Exit\s*$/i),
  ];
  for (const c of candidates) {
    const el = c.first();
    if (!(await el.isVisible().catch(() => false))) continue;
    await el.scrollIntoViewIfNeeded().catch(() => {});
    try {
      await el.click({ timeout: 15000 });
      return;
    } catch {
      try { await el.click({ force: true, timeout: 10000 }); return; } catch { /* next candidate */ }
    }
  }
  throw new Error('Exit button not found / not clickable on the case page');
}

// Sidebar sections of the case page (GLAUCOMA / LID / LASIK ...): open, clear what the form holds, type the fixed values, save.
async function fillCaseSection(page, sec, ctx) {
  const step = (m) => console.log(`  . ${sec.button}: ${m}`);
  await closeOpenModals(page);
  step('open');
  await page.getByRole('button', { name: sec.button, exact: true }).click(ZAB);
  const inputs = page.locator(`input[id^="${sec.prefix}"], textarea[id^="${sec.prefix}"]`);
  await expect(inputs.first()).toBeVisible(ZAB);

  step('fill');
  await inputs.evaluateAll((els) =>
    els.forEach((el) => {
      if (el.type === 'text' || el.tagName === 'TEXTAREA') {
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }),
  );
  for (const [id, value] of Object.entries(sec.fields || {})) await hfill(page.locator(`#${id}`), value, ZAB);

  step('save');
  const save = page.locator(sec.save);
  await guarded(ctx, `${sec.button} save`, {
    fields: page.locator(`input[id^="${sec.prefix}"], textarea[id^="${sec.prefix}"]`),
    fatal: false,
    action: () => save.click({ timeout: 30000 }).catch(() => save.click({ force: true, ...ZAB })),
  });
  await settle(page);
  await save.waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});
  await closeOpenModals(page); // form still open -> close it so the next section can be reached
  console.log(`  + ${sec.button} saved`);
}

function dateAfter(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return [d.getDate(), d.getMonth() + 1].map((n) => String(n).padStart(2, '0')).join('-') + '-' + d.getFullYear();
}

// Innermost table rows only (avoids matching a wrapper <tr> that contains the whole table)
const listRows = (page) => page.locator('tr:not(:has(tr))');

// What is on the list page (headers, first rows, clickable texts). Saved as list-page.txt so the page can be checked.
async function dumpList(page) {
  return page.evaluate(() => {
    const t = (el) => (el.innerText || '').replace(/\s+/g, ' ').trim();
    const out = ['URL: ' + location.href];
    const clickable = [...new Set([...document.querySelectorAll('a,button,[role=tab]')].filter((e) => e.offsetParent !== null).map(t).filter(Boolean))];
    out.push('Clickable texts: ' + clickable.slice(0, 60).join(' | '));
    const tables = [...document.querySelectorAll('table')];
    out.push('Tables: ' + tables.length + ' | iframes: ' + [...document.querySelectorAll('iframe')].map((f) => f.id || f.src).join(' | '));
    tables.slice(0, 6).forEach((tb, i) => {
      out.push(`--- table ${i} (${tb.offsetParent !== null ? 'visible' : 'hidden'}) headers: ` + [...tb.querySelectorAll('th')].map(t).join(' | '));
      [...tb.querySelectorAll('tbody tr')].slice(0, 12).forEach((r) => out.push('   ' + t(r)));
    });
    return out.join('\n');
  });
}

// First visible table row whose "Current Status" cell says Waiting (no case number needed).
// Returns where it is: { ti: table, ri: row, rxIdx: column of "Prescription" or -1 }.
function findWaitingRow(page, wantedCase, statusWord) {
  return page.evaluate(({ wantedCase, statusWord }) => {
    const t = (el) => (el ? el.innerText || el.textContent || '' : '').replace(/\s+/g, ' ').trim();
    const re = new RegExp('\\b' + statusWord + '\\b', 'i');
    const tables = [...document.querySelectorAll('table')];
    for (let ti = 0; ti < tables.length; ti++) {
      const tb = tables[ti];
      if (tb.offsetParent === null) continue; // hidden tab
      const heads = [...tb.querySelectorAll('thead th, thead td')].map(t);
      const statusIdx = heads.findIndex((h) => /status/i.test(h));
      const rxIdx = heads.findIndex((h) => /prescription/i.test(h));
      const rows = [...tb.querySelectorAll('tbody tr')];
      for (let ri = 0; ri < rows.length; ri++) {
        const cells = [...rows[ri].children];
        const ok = wantedCase
          ? t(rows[ri]).includes(wantedCase)
          : statusIdx >= 0
            ? re.test(t(cells[statusIdx]))
            : cells.some((c) => t(c).length < 40 && re.test(t(c)));
        if (ok) return { ti, ri, rxIdx, text: t(rows[ri]) };
      }
    }
    return null;
  }, { wantedCase, statusWord });
}

// Today's Attended Patient List -> Prescription: open the first row whose Current Status is Waiting
// (or the user's own caseNo). The case number is read from the page that opens, not needed to find the row.
async function openWaitingCase(page, wantedCase, attach) {
  const waitingText = data.waitingStatus || 'Waiting'; // change in the JSON if the list shows another word
  await settle(page);

  // open "Today's Attended Patient List" when it is a tab/menu item (harmless if it is only a heading)
  const nav = page.getByText(/Today.?s\s+Attended\s+Patient/i).first();
  if (await nav.isVisible().catch(() => false)) {
    await nav.click(ZAB).catch(() => {});
    await settle(page);
  }

  // always keep a copy of what the list looked like
  await attach('list-page.txt', await dumpList(page).catch((e) => `dump failed: ${e.message}`));

  const until = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = await findWaitingRow(page, wantedCase, escapeRegex(waitingText)).catch(() => null);
      if (hit) return hit;
      await page.waitForTimeout(500);
    }
    return null;
  };

  let hit = await until(20000);
  const search = page.locator('input[type="search"]:visible').first();
  if (!hit && (await search.count())) {
    await search.fill(wantedCase || waitingText); // long / paged list: use the table's own search box
    await settle(page);
  }
  hit = hit || (await until(ACTION_TIMEOUT));
  if (!hit) {
    const dump = await dumpList(page).catch(() => '');
    console.log(`--- list page dump ---\n${dump}`);
    throw new Error(wantedCase ? `Case ${wantedCase} not found in the list` : `No row with Current Status "${waitingText}" found (see list-page.txt)`);
  }
  console.log(`  Waiting row: ${hit.text}`);

  // click the Prescription cell/button of that row
  const row = page.locator('table').nth(hit.ti).locator('tbody tr').nth(hit.ri);
  const cell = hit.rxIdx >= 0 ? row.locator(':scope > *').nth(hit.rxIdx) : row;
  const candidates = [
    cell.locator('a, button'),
    row.getByRole('button', { name: /Prescription/i }),
    row.getByRole('link', { name: /Prescription/i }),
    row.locator('a[href*="xcase="]'),
    cell,
    row.locator('a, button'),
  ];
  let clicked = false;
  for (const c of candidates) {
    const el = c.first();
    if (await el.isVisible().catch(() => false)) {
      await el.click(ZAB);
      clicked = true;
      break;
    }
  }
  if (!clicked) throw new Error(`Waiting row found but nothing to click in it: ${hit.text}`);

  // the case number shows in brackets on the page that opens (can contain letters, e.g. OPD-20261028D0054101)
  const heading = page.getByText(/\(OPD-[A-Z0-9]+\)/i).first();
  await expect(heading, 'Case page did not open after selecting the Waiting row').toBeVisible(ZAB);
  const caseNo = ((await heading.innerText()).match(/OPD-[A-Z0-9]+/i) || [])[0];
  if (!caseNo) throw new Error('Could not read the case number after opening the Waiting row');
  return caseNo;
}

// Optional "Yes/OK/Confirm" popup after an action
async function confirmSwalIfAny(page, rx) {
  const spots = [page.locator('.swal2-popup')];
  if (rx) spots.push(rx.locator('.swal2-popup'));
  for (const spot of spots) {
    const swal = spot.first();
    if (!(await swal.waitFor({ state: 'visible', timeout: 2000 }).then(() => true, () => false))) continue;
    // a message with an OK/Yes button is confirmed; a plain message (no button, closes by itself) is just waited out
    const ok = swal.locator('.swal2-confirm');
    if (await ok.isVisible().catch(() => false)) await ok.click({ timeout: 10000 }).catch(() => {});
    await swal.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    return;
  }
}

// ---------------------------------------------------------------------------------------------
// Warnings and messages: never let a popup stop the run
//  - alert()/confirm() dialogs are accepted, SweetAlert popups are confirmed/closed, toasts/alerts are read
//  - when a warning shows (e.g. "field required"), empty required fields get random text and the action is repeated
//  - every message is logged and saved in the user's result file ("warnings")
// ---------------------------------------------------------------------------------------------
const WARN_RE = /required|mandatory|must|invalid|please|enter|select|fill|missing|cannot|can't|not allowed|already|error|fail|wrong|incorrect/i;
const AUTO_TEXT = ['Routine checkup', 'Stable condition', 'As advised', 'Follow up needed', 'No complaint', 'Normal'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();

// Read (and with dismiss=true close) the messages visible in the given page / frames.
async function readMessages(scopes, dismiss) {
  const found = [];
  for (const sc of scopes) {
    if (!sc) continue;
    const swal = sc.locator('.swal2-popup').first();
    if (await swal.isVisible().catch(() => false)) {
      const text = clean(await swal.innerText().catch(() => ''));
      const icon = await swal
        .evaluate((el) => {
          const i = [...el.querySelectorAll('.swal2-icon')].find((x) => getComputedStyle(x).display !== 'none');
          return i ? i.className : '';
        })
        .catch(() => '');
      const isQuestion = await swal.locator('.swal2-cancel').isVisible().catch(() => false); // "Are you sure?" style
      const kind = /success/.test(icon) ? 'success' : isQuestion ? 'info' : /error/.test(icon) ? 'warning' : WARN_RE.test(text) ? 'warning' : 'info';
      found.push({ text, kind, popup: true });
      if (dismiss) {
        const ok = swal.locator('.swal2-confirm');
        if (await ok.isVisible().catch(() => false)) await ok.click({ timeout: 5000 }).catch(() => {});
        await swal.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
      }
    }
    const boxes = sc.locator('.toast.show, .toast-message, .noty_body, .alert-danger, .alert-warning, .alert-success');
    const n = await boxes.count().catch(() => 0);
    for (let i = 0; i < Math.min(n, 5); i++) {
      const b = boxes.nth(i);
      if (!(await b.isVisible().catch(() => false))) continue;
      const text = clean(await b.innerText().catch(() => ''));
      const cls = (await b.getAttribute('class').catch(() => '')) || '';
      const kind = /success/.test(cls) ? 'success' : /danger|error|warning/.test(cls) || WARN_RE.test(text) ? 'warning' : 'info';
      found.push({ text, kind, popup: false });
    }
  }
  return found.filter((m) => m.text);
}

// Write random text into the empty REQUIRED fields (or, with all=true, into every empty visible field) of a form.
// Lookup boxes (code search) are left alone. Returns what was written.
async function fillMissing(fields, all) {
  if (!fields) return [];
  const toISO = (d) => d.toISOString().slice(0, 10);
  const later = new Date(Date.now() + 7 * 86400000);
  const date = dateAfter(7);
  return fields.evaluateAll(
    (els, arg) => {
      const flagged = (el) =>
        el.required || el.matches(':invalid') || /\b(required|is-invalid|has-error)\b/.test(el.className) ||
        el.getAttribute('aria-invalid') === 'true' || !!el.closest('.has-error, .is-invalid');
      const empty = (el) =>
        el.tagName === 'SELECT'
          ? el.value === '' || (el.selectedIndex <= 0 && /select|choose|--/i.test((el.options[0] && el.options[0].text) || ''))
          : String(el.value || '').trim() === '';
      const eligible = els.filter(
        (el) =>
          el.offsetParent !== null && !el.disabled && !el.readOnly &&
          !['hidden', 'checkbox', 'radio', 'button', 'submit', 'file', 'search'].includes(el.type) &&
          empty(el) && !(el.id && document.getElementById('search' + el.id)),
      );
      const targets = eligible.filter(flagged);
      const use = targets.length ? targets : arg.all ? eligible : [];
      const out = [];
      for (const el of use) {
        let v;
        if (el.tagName === 'SELECT') {
          const opts = [...el.options].filter((o) => o.value !== '');
          if (!opts.length) continue;
          v = opts[Math.floor(Math.random() * opts.length)].value;
        } else if (el.type === 'date') v = arg.iso;
        else if (/date/i.test(el.id)) v = arg.date;
        else if (el.type === 'number' || /duration|qty|quantity|days|count/i.test(el.id)) v = String(1 + Math.floor(Math.random() * 9));
        else v = arg.texts[Math.floor(Math.random() * arg.texts.length)];
        el.value = v;
        ['input', 'change', 'blur'].forEach((t) => el.dispatchEvent(new Event(t, { bubbles: true })));
        out.push(`${el.id || el.name || el.tagName}=${v}`);
      }
      return out;
    },
    { all: !!all, date, iso: toISO(later), texts: AUTO_TEXT },
  );
}

// Run `action`; watch for messages. A warning -> write random text in the empty required fields and repeat (max `tries`).
// done(): true when the action visibly worked. Without done(): the action is fine when no warning shows within 3 s.
async function guarded(ctx, label, { frame, fields, fillAll = false, action, done, tries = 3, minWait = 0, fatal = true, failText = 'not done' }) {
  const scopes = [ctx.page, ctx.rx, frame];
  const baseline = new Set((await readMessages(scopes, false).catch(() => [])).filter((m) => !m.popup).map((m) => m.text));
  const all = [];

  for (let attempt = 1; attempt <= tries + 1; attempt++) {
    await action();
    if (minWait) await sleep(minWait);

    const seen = new Set();
    const start = Date.now();
    const limit = done ? 45000 : 2000;
    let firstMsg = 0;
    let bad = false;
    let ok = false;
    while (Date.now() - start < limit) {
      const dlg = ctx.takeDialog && ctx.takeDialog();
      const got = dlg ? [{ text: dlg, kind: WARN_RE.test(dlg) ? 'warning' : 'info', popup: true }] : [];
      got.push(...(await readMessages(scopes, true).catch(() => [])));
      for (const m of got) {
        if (!m.popup && baseline.has(m.text)) continue;
        const k = m.kind + m.text;
        if (seen.has(k)) continue;
        seen.add(k);
        all.push(m);
        if (ctx.warn) ctx.warn({ label, kind: m.kind, text: m.text });
        console.log(`  ! ${label}: ${m.kind} message: "${m.text}"`);
        if (!firstMsg) firstMsg = Date.now();
        if (m.kind === 'warning') bad = true;
      }
      if (done) {
        if (await done().catch(() => false)) { ok = true; break; }
        if (firstMsg && Date.now() - firstMsg > 4000) break;
      } else if (bad) break;
      await sleep(200);
    }
    if (!done && !bad) ok = true;
    if (ok) return all;
    if (done && !all.length) break; // nothing shown and not done: repeating would only click again
    if (attempt > tries) break;

    const filled = await fillMissing(fields, fillAll).catch(() => []);
    console.log(`  ~ ${label}: wrote random text in ${filled.length} field(s) [${filled.join(', ')}] -> retry ${attempt}/${tries}`);
    if (ctx.warn) ctx.warn({ label, filled });
  }

  const why = all.length ? `message: "${all.map((m) => m.text).join(' | ')}"` : 'no message shown';
  if (fatal) throw new Error(`${label}: ${failText} (${why})`);
  console.log(`  ! ${label}: ${failText} (${why}) - continuing`);
  return all;
}

// The case's row in the list (after Exit): shows the list again if needed
async function showCaseRow(page, caseNo) {
  const row = listRows(page).filter({ hasText: caseNo }).first();
  if (await row.waitFor({ state: 'visible', timeout: 20000 }).then(() => true, () => false)) return row;
  const nav = page.getByText(/Today.?s\s+Attended\s+Patient/i).first();
  if (await nav.isVisible().catch(() => false)) {
    await nav.click(ZAB).catch(() => {});
    await settle(page);
  }
  const search = page.locator('input[type="search"]:visible').first();
  if (await search.count()) await search.fill(caseNo);
  await expect(row, `Case ${caseNo} not found in the list`).toBeVisible(ZAB);
  return row;
}

// ---------------------------------------------------------------------------------------------
// Tests: one per user, all running in parallel
// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------
// Popup / message watcher: runs beside the workflow of one user.
//  - every message the page shows is logged and saved (SweetAlert popups, toast messages, red/yellow alert boxes, browser dialogs)
//  - a browser dialog (alert/confirm) is accepted
//  - a SweetAlert popup that stays open for 4 s without the script handling it is answered
//    (OK / Yes / Save; "Cancel" when the text sounds destructive) so it cannot block the process
// ---------------------------------------------------------------------------------------------
const scanMessages = () => {
  const shown = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const tx = (el) => (el ? el.innerText || '' : '').replace(/\s+/g, ' ').trim();
  const out = [];
  document.querySelectorAll('.swal2-popup').forEach((p) => {
    if (!shown(p)) return;
    const type = ['error', 'warning', 'info', 'success', 'question'].find((k) => shown(p.querySelector('.swal2-icon.swal2-' + k))) || 'info';
    const text = (tx(p.querySelector('.swal2-title')) + ' ' + tx(p.querySelector('.swal2-html-container, .swal2-content'))).trim() || tx(p);
    out.push({ kind: 'swal', type, text, hasConfirm: shown(p.querySelector('.swal2-confirm')), hasCancel: shown(p.querySelector('.swal2-cancel')) });
  });
  document.querySelectorAll('.toast-error, .toast-warning, .toast-info, .toast-success').forEach((el) => {
    if (!shown(el)) return;
    const type = (el.className.match(/toast-(error|warning|info|success)/) || [])[1] || 'info';
    out.push({ kind: 'toast', type, text: tx(el) });
  });
  document.querySelectorAll('.alert-danger, .alert-warning').forEach((el) => {
    if (!shown(el) || !tx(el)) return;
    out.push({ kind: 'alert-box', type: el.classList.contains('alert-danger') ? 'error' : 'warning', text: tx(el) });
  });
  return out.filter((m) => m.text);
};

function startPopupWatcher(page, onMessage) {
  const ANSWER_AFTER_MS = 3000;
  const DESTRUCTIVE = /delete|remove|discard/i;
  const seen = new Map();
  let busy = false;

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const present = new Set();
      for (const frame of page.frames()) {
        let items = [];
        try { items = await frame.evaluate(scanMessages); } catch { continue; }
        for (const it of items) {
          const key = `${frame.url()}|${it.kind}|${it.text}`;
          present.add(key);
          let st = seen.get(key);
          if (!st) {
            st = { t0: Date.now(), answered: false };
            seen.set(key, st);
            onMessage(it);
          }
          if (it.kind === 'swal' && !st.answered && Date.now() - st.t0 >= ANSWER_AFTER_MS) {
            st.answered = true;
            const cancel = (DESTRUCTIVE.test(it.text) && it.hasCancel) || (!it.hasConfirm && it.hasCancel);
            const sel = cancel ? '.swal2-popup .swal2-cancel' : it.hasConfirm ? '.swal2-popup .swal2-confirm' : null;
            if (sel) await frame.locator(sel).first().click({ timeout: 5000 }).catch(() => {});
            else await page.keyboard.press('Escape').catch(() => {});
          }
        }
      }
      for (const k of [...seen.keys()]) if (!present.has(k)) seen.delete(k); // gone -> a new one counts again
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => tick().catch(() => {}), 500);
  return { stop: () => clearInterval(timer) };
}

// one base seed for the whole run; each user gets base + user position, so users pick differently but a run can be repeated.
// Taken from the config's RUN_STAMP so every worker (= every user) gets the same base.
const BASE_SEED = process.env.RX_SEED
  ? Number(process.env.RX_SEED)
  : Number((process.env.RUN_STAMP || String(Date.now())).replace(/\D/g, '')) >>> 0;

// merge every user's result file into rx-summary.json (each user's test rewrites it when it finishes)
function writeSummary() {
  const all = users
    .map((u) => path.join(RESULT_DIR, `${u.id}.json`))
    .filter((f) => fs.existsSync(f))
    .map((f) => JSON.parse(fs.readFileSync(f, 'utf-8')));
  fs.writeFileSync(path.join(RESULT_DIR, 'rx-summary.json'), JSON.stringify(all, null, 2));
}

test.describe(`Prescription - ${users.length} user(s) at the same time`, () => {
  test.describe.configure({ mode: 'parallel' });

  // one user's whole workflow, in its own browser window
  async function runUser(browser, user, testInfo) {
      const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
      context.setDefaultTimeout(ACTION_TIMEOUT);
      context.setDefaultNavigationTimeout(ACTION_TIMEOUT);
      const page = await context.newPage();

      // 8 min per user: closing the window stops this user, the other users carry on
      let timedOut = false;
      const killer = setTimeout(() => {
        timedOut = true;
        context.close().catch(() => {});
      }, USER_TIMEOUT);
      const seed = (BASE_SEED + data.users.findIndex((u) => u.id === user.id)) >>> 0;
      const rng = makeRng(seed);
      const t0 = Date.now();
      const result = { user: user.id, seed, status: 'running', caseNo: null, picked: {}, steps: [], screenshots: [], messages: [] };
      // replace any result file left from an earlier run, so the summary never shows an old result for this user
      fs.writeFileSync(path.join(RESULT_DIR, `${user.id}.json`), JSON.stringify(result, null, 2));

      const log = (m) => console.log(`[${user.id}] ${m}`);

      // run one named step: records pass/fail + time, rethrows on failure
      let currentStep = '';
      const popupErrors = [];
      const run = async (name, fn) => {
        const s = Date.now();
        currentStep = name;
        const errorsBefore = popupErrors.length;
        try {
          await sweep();
          await think(1.5);
          const r = await fn();
          // "failOnErrorPopup": true in the JSON = stop this user as soon as an error message was shown during the step
          if (data.failOnErrorPopup && popupErrors.length > errorsBefore) {
            throw new Error(`Error message shown: ${popupErrors[popupErrors.length - 1].text}`);
          }
          result.steps.push({ name, status: 'passed', ms: Date.now() - s });
          return r;
        } catch (e) {
          result.steps.push({ name, status: 'failed', ms: Date.now() - s, error: String(e.message).split('\n')[0] });
          throw e;
        }
      };

      const shot = async (label) => {
        const file = testInfo.outputPath(`${user.id}-${label}.png`);
        await page.screenshot({ path: file, fullPage: true });
        await testInfo.attach(`${user.id}-${label}`, { path: file, contentType: 'image/png' });
        result.screenshots.push(file);
      };

      // report opened as a separate window/tab: screenshot it and close it
      context.on('page', async (popup) => {
        try {
          await popup.waitForLoadState('load', { timeout: 15000 });
          const file = testInfo.outputPath(`${user.id}-popup-${result.screenshots.length}.png`);
          await popup.screenshot({ path: file, fullPage: true });
          result.screenshots.push(file);
          await popup.close();
        } catch { /* popup already closed */ }
      });

      // messages / warnings shown by the page are logged, saved and (if they block) answered
      const watcher = startPopupWatcher(page, (m) => {
        const entry = { step: currentStep || '-', kind: m.kind, type: m.type, text: String(m.text).slice(0, 300) };
        result.messages.push(entry);
        if (m.type === 'error') popupErrors.push(entry);
        log(`  ! page message [${m.kind}/${m.type}] "${entry.text}" (during: ${entry.step})`);
      });

      // shared prescription block + this user's own overrides; "random.<section>" = fixed fields + count for the random items
      const rxData = { ...data.prescription, ...(user.prescription || {}) };
      const rnd = rxData.random || {};
      const cfg = (k) => ({ count: 1, ...(rnd[k] || {}) });
      const used = { medications: new Set(), diagnosis: new Set(), investigations: new Set(), surgical: new Set(), injections: new Set() };
      result.picked = { medications: [], diagnosis: [], investigations: [], surgical: [], injections: [] };
      log(`seed ${seed} (repeat this run with RX_SEED=${BASE_SEED})`);

      // messages: alert()/confirm() are accepted and noted, popups are handled by guarded()/sweep()
      result.warnings = [];
      let pendingDialog = null;
      page.on('dialog', async (d) => {
        pendingDialog = d.message();
        result.warnings.push({ label: 'dialog', kind: 'dialog', text: d.message() });
        console.log(`[${user.id}]  ! dialog: "${d.message()}"`);
        await d.accept().catch(() => {});
      });
      const ctx = {
        page,
        rx: null,
        warn: (w) => result.warnings.push(w),
        takeDialog: () => { const m = pendingDialog; pendingDialog = null; return m; },
      };
      const add = (frame, key, label) => addAndCheck(frame, key, label, ctx);
      // close any popup left on screen before the next step
      const sweep = () =>
        readMessages([page, ctx.rx], true)
          .then((ms) => ms.filter((m) => m.popup).forEach((m) => ctx.warn({ label: 'popup', kind: m.kind, text: m.text })))
          .catch(() => {});

      try {
        // ---------- 1. Login -> Hospital ----------
        await run('Login', async () => {
          await page.goto(data.baseUrl, ZAB);
          await hfill(page.getByRole('textbox', { name: 'Enter User ID' }), user.id, ZAB);
          await hfill(page.getByRole('textbox', { name: 'Enter Password' }), user.password ?? '', ZAB);
          await page.getByRole('button', { name: 'LOGIN' }).click(ZAB);
          await page.locator(`a[href="login?id=${user.hospitalId || data.hospitalId}"]`).click(ZAB);
        });

        // ---------- 2. Waiting patient ----------
        const caseNo = await run('Open Waiting case', () =>
          openWaitingCase(page, user.caseNo, (name, body) => testInfo.attach(`${user.id}-${name}`, { body, contentType: 'text/plain' })));
        result.caseNo = caseNo;
        log(`Case ${caseNo}`);

        // ---------- 1st: case history, next: GLAUCOMA / LID / LASIK (as in the raw process) ----------
        const prescriptionBtn = page.locator('.modal-trigger.prescription');
        await settle(page);
        const locked = /locked/.test((await prescriptionBtn.getAttribute('class')) || '');
        // "alwaysSaveHistory": false in the JSON = save the history only when the case is new (sidebar locked)
        if (locked || data.alwaysSaveHistory !== false) {
          await run('Save case history', () => saveCaseHistory(page, user.history || data.history, ctx));
        }
        for (const sec of user.caseSections || data.caseSections || []) {
          await run(`Case section ${sec.button}`, () => fillCaseSection(page, sec, ctx));
        }

        // ---------- PRESCRIPTION popup ----------
        await run('Open prescription', async () => {
          await prescriptionBtn.click(ZAB);
        });
        const rx = page.frameLocator('#prescriptionFrame');
        ctx.rx = rx;
        await expect(rx.getByText(`Medication Advice for ${caseNo}`)).toBeVisible(ZAB);

        // ---------- Medications (random from server list) ----------
        await run('Medications', async () => {
          const c = cfg('medications');
          for (let k = 0; k < c.count; k++) {
            const code = await pickRandomLookup(rx, 'xitem1', c, rng, used.medications);
            await fillIf(rx, 'xdose', c.dose);
            await selectIf(rx, 'xeye', c.eye);
            await add(rx, code, `Medicine ${code} | ${c.dose}`);
            result.picked.medications.push(code);
          }
        });

        // ---------- Diagnosis (random from server list) ----------
        await run('Diagnosis', async () => {
          const c = cfg('diagnosis');
          const f = await openTab(rx, TABS.diagnosis, 'xprovdiagnosis');
          for (let k = 0; k < c.count; k++) {
            await selectIf(f, 'xtype', c.type);
            const code = await pickRandomLookup(f, 'xprovdiagnosis', c, rng, used.diagnosis);
            await fillIf(f, 'xdiagnosis', c.typeDiagnosis);
            await selectIf(f, 'xeye', c.eye);
            await add(f, code, `Diagnosis ${code}`);
            result.picked.diagnosis.push(code);
          }
        });

        // ---------- Investigation (random from server list) ----------
        await run('Investigation', async () => {
          const c = cfg('investigations');
          const f = await openTab(rx, TABS.investigation, 'xitem');
          for (let k = 0; k < c.count; k++) {
            const code = await pickRandomLookup(f, 'xitem', c, rng, used.investigations);
            await selectIf(f, 'xeye', c.eye);
            await fillIf(f, 'xremarks', c.remarks);
            await add(f, code, `Investigation ${code}`);
            result.picked.investigations.push(code);
          }
        });

        // ---------- Surgical / Injection (random from server list, same form) ----------
        for (const [tab, key, label] of [
          [TABS.surgical, 'surgical', 'Surgical'],
          [TABS.injection, 'injections', 'Injection'],
        ]) {
          await run(label, async () => {
            const c = cfg(key);
            const f = await openTab(rx, tab, 'xitem');
            for (let k = 0; k < c.count; k++) {
              const code = await pickRandomLookup(f, 'xitem', c, rng, used[key]);
              await selectIf(f, 'xrem', c.anesthesia);
              await selectIf(f, 'xeye', c.eye);
              await fillIf(f, 'xremarks', c.remarks);
              await fillIf(f, 'xnote', c.counselling);
              await add(f, code, `${label} ${code}`);
              result.picked[key].push(code);
            }
          });
        }

        // ---------- Advice (fixed) ----------
        if (rxData.advice?.length) {
          await run('Advice', async () => {
            const f = await openTab(rx, TABS.advice, 'xfamilyother');
            for (const a of rxData.advice) {
              await fillIf(f, 'xfamilyother', a);
              await add(f, a, `Advice "${a}"`);
            }
          });
        }

        // ---------- Referral (fixed) ----------
        const r = rxData.referral;
        if (r) {
          await run('Referral', async () => {
            const f = await openTab(rx, TABS.referral, 'xdoctor1');
            if (r.referTo) await pickLookup(f, 'xdoctor1', r.referTo);
            await fillIf(f, 'xremarks', r.reason);
            if (r.referredBy) await pickLookup(f, 'xreferralto', r.referredBy);
            await fillIf(f, 'xplan', r.plan);
            await fillIf(f, 'xcomments', r.comments);
            await fillIf(f, 'xprocedure', r.procedure);
            await add(f, r.reason, `Referral to ${r.referTo}`);
          });
        }

        // ---------- Followup (fixed; date = today + duration when in days) ----------
        const fu = rxData.followup;
        if (fu) {
          await run('Followup', async () => {
            const f = await openTab(rx, TABS.followup, 'xduration');
            await selectIf(f, 'xunit', fu.unit);
            await fillIf(f, 'xduration', fu.duration);
            const date = fu.date || (/^days?$/i.test(fu.unit || '') ? dateAfter(Number(fu.duration)) : undefined);
            if (date) {
              await hfill(f.locator('#xdatedatediv'), date);
              await f.locator('#xdatedatediv').press('Tab');
            }
            await fillIf(f, 'xnote', fu.note);
            await add(f, fu.note, `Followup ${fu.duration} ${fu.unit}`);
          });
        }

        // ---------- 4. Review from the Print tab ----------
        await run('Review prescription (Print tab)', async () => {
          await rx.locator(`#nav-detail-tab${TABS.print}`).or(rx.getByRole('tab', { name: /Print/ })).first().click(ZAB);
          const pf = rx.frameLocator(`#iframedetailscreen${TABS.print}`);

          const reports = [
            { button: /View Prescription/, modal: '#mment', label: 'view-prescription', close: (m) => m.getByLabel('Close').first() },
            { button: /Prescription Without Optics/, modal: '#mment3', label: 'without-optics', close: (m) => m.getByText('Close').first() },
          ];

          for (const rep of reports) {
            const btn = pf.getByRole('button', { name: rep.button }).or(rx.getByRole('button', { name: rep.button })).first();
            await btn.click(ZAB);

            // the report window may sit in the print frame or in the popup frame
            const modal = pf.locator(rep.modal).or(rx.locator(rep.modal)).first();
            await expect(modal, `${rep.label} report did not open`).toBeVisible(ZAB);
            await settle(page);
            await shot(`print-${rep.label}`);

            await think(0.5);
            // report's own close control first (short timeout), then the generic closer (X / Close / Escape / hide)
            const closed = await rep.close(modal).click({ timeout: 3000 }).then(() => true, () => false);
            if (!closed) {
              log(`  ~ ${rep.label}: close control not clickable, using fallback closer`);
              await closeModalRobust(page, modal);
            }
            await expect(modal, `${rep.label} report did not close`).toBeHidden(ZAB);
            log(`  + Reviewed ${rep.label}`);
          }
        });

        // ---------- 5. COMPLETED ----------
        await run('Complete prescription', async () => {
          await guarded(ctx, 'Complete', {
            fields: rx.locator('input:not([type=hidden]), textarea, select'),
            fatal: false,
            action: () => rx.locator('#Completed').click(ZAB),
          });
          await confirmSwalIfAny(page, rx);
          await settle(page);
          await closeModalRobust(page, page.locator('#modal-prescription')); // close the prescription popup
          await expect(page.locator('#modal-prescription')).toBeHidden(ZAB);
        });

        // case page: the finished prescription can be viewed (soft check - the list status below is the real proof)
        await run('Case page report after completion', async () => {
          await settle(page);
          await testInfo.attach(`${user.id}-after-complete.txt`, {
            body: await dumpList(page).catch((e) => `dump failed: ${e.message}`),
            contentType: 'text/plain',
          });
          const viewBtn = page.getByRole('button', { name: /View Prescription/ }).first();
          if (!(await viewBtn.waitFor({ state: 'visible', timeout: 30000 }).then(() => true, () => false))) {
            log('  ! "View Prescription" not shown on the case page: completion is checked in the list instead');
            return;
          }
          await viewBtn.click(ZAB);
          const modal = page.locator('#prescriptionModal2');
          await expect(modal).toBeVisible(ZAB);
          await settle(page);
          await shot('case-final-report');
          await closeModalRobust(page, modal);
          await expect(modal).toBeHidden(ZAB);
        });

        // ---------- 6. Back to the list: status Completed + final report ----------
        await run('Back to list', async () => {
          await clickExit(page);
          await settle(page);
          await showCaseRow(page, caseNo);
        });

        await run('Verify status Completed in list', async () => {
          let row = await showCaseRow(page, caseNo);
          let done = /Completed/i.test(await row.innerText());
          if (!done) { // list may be stale: reload once
            await page.reload(ZAB);
            await settle(page);
            row = await showCaseRow(page, caseNo);
            done = /Completed/i.test(await row.innerText());
          }
          await shot('list-completed');
          expect(done, `Case ${caseNo} is not Completed in the list: ${await row.innerText()}`).toBe(true);
        });

        await run('Review final report from list', async () => {
          const row = await showCaseRow(page, caseNo);
          await row
            .getByRole('button', { name: /Prescription/i })
            .or(row.getByRole('link', { name: /Prescription/i }))
            .or(row.getByRole('button'))
            .first()
            .click(ZAB);
          const modal = page.locator('.modal.show').first();
          await expect(modal, 'Final report did not open').toBeVisible(ZAB);
          await settle(page);
          await shot('final-report');
          await closeModalRobust(page, modal);
          await expect(page.locator('.modal.show')).toHaveCount(0, ZAB);
        });

        result.status = 'passed';
        log('Done');
      } catch (e) {
        result.status = 'failed';
        result.error = timedOut ? `User time limit of ${USER_TIMEOUT / 60000} min reached` : String(e.message).split('\n')[0];
        const lastMsg = result.messages.filter((m) => m.type === 'error' || m.type === 'warning').slice(-1)[0];
        if (lastMsg) result.error += ` | last page message: ${lastMsg.text}`;
        await shot('FAILED').catch(() => {});
        throw e;
      } finally {
        result.durationSec = Math.round((Date.now() - t0) / 1000);
        fs.writeFileSync(path.join(RESULT_DIR, `${user.id}.json`), JSON.stringify(result, null, 2));
        await testInfo.attach(`result-${user.id}`, { body: JSON.stringify(result, null, 2), contentType: 'application/json' });
        watcher.stop();
        if (result.messages.length) {
          await testInfo.attach(`${user.id}-messages.json`, { body: JSON.stringify(result.messages, null, 2), contentType: 'application/json' });
        }
        clearTimeout(killer);
        await context.close().catch(() => {});
      }
  }

  // one test per user: each passes or fails on its own, so the report counts users
  for (const user of users) {
    test(`Prescription - user ${user.id} @chromium`, async ({ browser }, testInfo) => {
      // a little longer than the user's own limit, so the user's clean-up (screenshot, result file) still runs
      test.setTimeout(USER_TIMEOUT + 60 * 1000);
      try {
        await runUser(browser, user, testInfo);
      } finally {
        writeSummary();
        const r = JSON.parse(fs.readFileSync(path.join(RESULT_DIR, `${user.id}.json`), 'utf-8'));
        console.log(`[${r.status.toUpperCase()}] user ${r.user} case ${r.caseNo || '-'} (${r.durationSec}s)${r.error ? ' - ' + r.error : ''}`);
      }
    });
  }
});