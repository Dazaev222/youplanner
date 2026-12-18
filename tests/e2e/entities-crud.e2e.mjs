/* Hermetic YouPlanner CRUD/persisted-state E2E.
 *
 * Run: node tests/e2e/entities-crud.e2e.mjs
 * Local server: http://127.0.0.1:8942
 *
 * Every domain is exercised through the real UI. Data functions are imported
 * only to read the application's clock/day boundary, calculate expected prayer
 * times, and observe when background cloud synchronization has settled.
 */
import { chromium } from 'playwright';
import http from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { extname, join, dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const ARTIFACT_DIR = join(ROOT, '.test_tmp', 'entities-crud');
const PORT = 8942;
const BASE = `http://127.0.0.1:${PORT}`;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const networkTotals = { local: 0, firebase: 0, auth: 0, blocked: 0 };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, BASE);
    const pathname = decodeURIComponent(url.pathname);
    const file = resolve(ROOT, `.${pathname === '/' ? '/index.html' : pathname}`);
    const rel = relative(ROOT, file);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      res.writeHead(403);
      return res.end('forbidden');
    }
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch (error) {
    res.writeHead(error && error.code === 'ENOENT' ? 404 : 500);
    res.end(error && error.code === 'ENOENT' ? 'not found' : 'server error');
  }
});

function seedData() {
  return {
    'youplanner.habits': JSON.stringify([
      { id: 'h6', name: 'Каза', type: 'number', unit: 'раз', goal: 3, time: null },
    ]),
    'youplanner.records': '{}',
    'youplanner.migrations': JSON.stringify({ press: true }),
    'youplanner.qaza': JSON.stringify({
      version: 3,
      cursor: 0,
      remaining: { fajr: 2, zuhr: 2, asr: 2, maghrib: 2, isha: 2 },
      history: [],
    }),
    'youplanner.qaza.log': JSON.stringify({
      version: 1,
      since: '2026-01-01',
      entries: [],
    }),
    'youplanner.schedule': JSON.stringify({
      weekday: [{ time: '06:00', text: 'Синтетический якорь' }],
      weekend: [],
      fasting: [],
      physical: [],
    }),
    'youplanner.matrix.tasks': '[]',
  };
}

async function newHarness(browser) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: 'ru-RU',
    timezoneId: 'Europe/Moscow',
    serviceWorkers: 'block',
    permissions: ['geolocation'],
    geolocation: { latitude: 55.75166, longitude: 37.61786 },
  });

  // In-memory RTDB: writes survive reloads and the first cloud reconciliation
  // cannot replace newer local data with a permanently empty remote node.
  const db = new Map();
  const stats = { local: 0, firebase: 0, auth: 0, blocked: 0 };
  await context.route('**/*', (route) => {
    const request = route.request();
    const url = request.url();
    let parsed;
    try { parsed = new URL(url); } catch { parsed = null; }

    if (parsed && parsed.origin === BASE) {
      stats.local++;
      return route.continue();
    }
    if (parsed && /(^|\.)firebaseio\.com$/.test(parsed.hostname)) {
      stats.firebase++;
      const path = parsed.pathname.replace(/\.json$/, '');
      const method = request.method();
      if (method === 'PUT' || method === 'POST') {
        const body = request.postData() ?? 'null';
        db.set(path, body);
        return route.fulfill({ status: 200, contentType: 'application/json', body });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: db.get(path) ?? 'null',
      });
    }
    if (parsed && /(^|\.)(securetoken|identitytoolkit)\.googleapis\.com$/.test(parsed.hostname)) {
      stats.auth++;
      return route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
    }

    stats.blocked++;
    return route.abort();
  });

  // One-shot seed: reload must preserve every user mutation made by the test.
  await context.addInitScript((seed) => {
    if (localStorage.getItem('youplanner.e2e-seeded') === '1') return;
    for (const [key, value] of Object.entries(seed)) localStorage.setItem(key, value);
    localStorage.setItem('youplanner.e2e-seeded', '1');
  }, seedData());

  const page = await context.newPage();
  const pageErrors = [];
  const dialogs = [];
  page.on('pageerror', (error) => pageErrors.push(String(error && error.stack || error)));
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.accept();
  });

  await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#main:not([hidden])', { timeout: 15000 });
  await page.waitForSelector('#habits-tbody tr[data-habit-id="h6"]', { timeout: 15000 });
  await waitForSync(page);

  return {
    browser,
    context,
    page,
    pageErrors,
    dialogs,
    stats,
    close: async () => {
      for (const key of Object.keys(stats)) networkTotals[key] += stats[key];
      await context.close();
    },
  };
}

async function readJson(page, key) {
  const raw = await page.evaluate((storageKey) => localStorage.getItem(storageKey), key);
  assert.notEqual(raw, null, `localStorage key is missing: ${key}`);
  try {
    return JSON.parse(raw);
  } catch (error) {
    assert.fail(`Invalid JSON in ${key}: ${raw}\n${error.message}`);
  }
}

async function waitForJson(page, key, predicate, expected = undefined, timeout = 12000) {
  const deadline = Date.now() + timeout;
  let last;
  let lastError;
  while (Date.now() < deadline) {
    try {
      last = await readJson(page, key);
      if (predicate(last, expected)) return last;
    } catch (error) {
      lastError = error;
    }
    await page.waitForTimeout(50);
  }
  const detail = lastError ? `\nlast read error: ${lastError.message}` : `\nlast value: ${JSON.stringify(last)}`;
  assert.fail(`Timed out waiting for persisted ${key}${detail}`);
}

async function waitForSync(page) {
  await page.waitForFunction(async () => {
    const sync = await import('./js/sync/sync.js');
    return sync.cloudReady === true
      && sync.syncTimer === null
      && sync.syncExchange === null
      && sync.syncing === false;
  }, null, { timeout: 20000 });
}

async function reloadReady(page) {
  await waitForSync(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#main:not([hidden])', { timeout: 15000 });
  await page.waitForSelector('#habits-tbody tr[data-habit-id="h6"]', { timeout: 15000 });
  await waitForSync(page);
}

async function todayISO(page) {
  return page.evaluate(() => {
    const date = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  });
}

async function visible(page, selector, timeout = 8000) {
  await page.waitForSelector(`${selector}:not([hidden])`, { timeout });
}

async function gotoSettings(page) {
  if (await page.locator('#settings-view:not([hidden])').count()) return;
  await page.click('#settings-btn');
  await visible(page, '#settings-view');
}

async function backToMainFromSettings(page) {
  if (!(await page.locator('#settings-view:not([hidden])').count())) return;
  await page.click('#settings-back');
  await visible(page, '#main');
}

async function gotoQaza(page) {
  if (!(await page.locator('#qaza-view:not([hidden])').count())) {
    await page.click('#qaza-btn');
    await visible(page, '#qaza-view');
  }
}

async function gotoPrayer(page) {
  await gotoQaza(page);
  if (!(await page.locator('#prayer-view:not([hidden])').count())) {
    await page.click('#prayer-btn');
    await visible(page, '#prayer-view');
  }
}

async function gotoPrayerSettings(page) {
  if (await page.locator('#prayer-settings-view:not([hidden])').count()) return;
  if (await page.locator('#prayer-view:not([hidden])').count()) {
    await page.click('#prayer-back');
    await visible(page, '#qaza-view');
  }
  if (await page.locator('#qaza-view:not([hidden])').count()) {
    await page.click('#qaza-back');
    await visible(page, '#main');
  }
  await gotoSettings(page);
  await page.click('#settings-prayer');
  await visible(page, '#prayer-settings-view');
}

async function gotoFast(page) {
  await gotoQaza(page);
  if (!(await page.locator('#fast-view:not([hidden])').count())) {
    await page.click('#fast-btn');
    await visible(page, '#fast-view');
  }
}

async function gotoSchedule(page) {
  if (!(await page.locator('#schedule-view:not([hidden])').count())) {
    await page.click('#schedule-btn');
    await visible(page, '#schedule-view');
  }
}

async function openScheduleEditor(page) {
  if (await page.locator('#schedule-view:not([hidden])').count()) {
    await page.click('#schedule-back');
    await visible(page, '#main');
  }
  await gotoSettings(page);
  await page.click('#settings-edit-schedule');
  await visible(page, '#schedule-edit-view');
  await page.click('#schedule-edit-switch button[data-schedule-type="weekday"]');
}

async function gotoMatrix(page) {
  await gotoSettings(page);
  await page.click('#settings-stats');
  await visible(page, '#stats-view');
  await page.click('#stats-row-matrix');
  await visible(page, '#matrix-view');
  await page.waitForSelector('#matrix-screen', { timeout: 8000 });
}

async function assertNoPageErrors(harness) {
  assert.deepEqual(harness.pageErrors, [], `pageerror:\n${harness.pageErrors.join('\n---\n')}`);
}

async function saveFailureArtifact(harness, name, error) {
  await mkdir(ARTIFACT_DIR, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const slug = name.replace(/[^a-zA-Z0-9а-яА-ЯёЁ]+/gi, '-').replace(/^-|-$/g, '').slice(0, 70);
  const base = join(ARTIFACT_DIR, `${timestamp}-${slug}`);
  let storage = {};
  let url = '';
  if (harness && harness.page && !harness.page.isClosed()) {
    url = harness.page.url();
    storage = await harness.page.evaluate(() => {
      const result = {};
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key && key.startsWith('youplanner.')) result[key] = localStorage.getItem(key);
      }
      return result;
    }).catch((readError) => ({ unreadable: String(readError) }));
    await harness.page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
  }
  const report = [
    `step: ${name}`,
    `time: ${new Date().toISOString()}`,
    `url: ${url}`,
    `pageerror: ${JSON.stringify(harness?.pageErrors || [], null, 2)}`,
    `dialogs: ${JSON.stringify(harness?.dialogs || [], null, 2)}`,
    `network: ${JSON.stringify(harness?.stats || {}, null, 2)}`,
    '',
    String(error && error.stack || error),
    '',
    'localStorage:',
    JSON.stringify(storage, null, 2),
  ].join('\n');
  await writeFile(`${base}.txt`, report, 'utf8');
  console.error(`        artifact: ${base}.txt`);
}

async function runDomain(browser, name, fn) {
  let harness;
  try {
    harness = await newHarness(browser);
    await fn(harness);
    assertNoPageErrors(harness);
  } catch (error) {
    await saveFailureArtifact(harness, name, error);
    throw error;
  } finally {
    if (harness) await harness.close();
  }
}

let passed = 0;
let failed = 0;
async function step(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(String(error && error.stack || error).split('\n').map((line) => `        ${line}`).join('\n'));
  }
}

/* 1. Habit: create -> edit -> record -> reload -> delete -> tombstone reload. */
async function habitScenario(browser) {
  await runDomain(browser, 'habit-crud', async ({ page, dialogs }) => {
    await gotoSettings(page);
    await page.click('#settings-edit-habits');
    await visible(page, '#habits-edit-view');
    await page.click('#habits-edit-add');
    await visible(page, '#habit-modal');
    await page.fill('#form-name', 'E2E Привычка');
    await page.selectOption('#form-type', 'boolean');
    await page.click('#habit-form button[type="submit"]');
    await page.click('#modal-close');
    await page.waitForSelector('#habit-modal', { state: 'hidden', timeout: 8000 });

    const created = await waitForJson(page, 'youplanner.habits',
      (habits) => Array.isArray(habits) && habits.some((habit) => habit.name === 'E2E Привычка'));
    const habit = created.find((item) => item.name === 'E2E Привычка');
    assert.ok(habit && habit.id, 'UI created a habit with an id');
    const habitId = habit.id;
    assert.equal(habit.type, 'boolean');
    assert.equal(await page.locator(`li[data-habit-id="${habitId}"] .edit-name`).count(), 1);

    await page.click(`li[data-habit-id="${habitId}"] .habit-row-head`);
    await visible(page, `li[data-habit-id="${habitId}"] .edit-save`);
    await page.fill(`li[data-habit-id="${habitId}"] .edit-name`, 'E2E Привычка изменена');
    await page.selectOption(`li[data-habit-id="${habitId}"] .edit-type`, 'number');
    await page.fill(`li[data-habit-id="${habitId}"] .edit-unit`, 'раз');
    await page.fill(`li[data-habit-id="${habitId}"] .edit-goal`, '7');
    await page.click(`li[data-habit-id="${habitId}"] .edit-save`);

    const edited = await waitForJson(page, 'youplanner.habits', (habits) =>
      Array.isArray(habits) && habits.some((item) => item.id === habitId
        && item.name === 'E2E Привычка изменена' && item.type === 'number'), habitId);
    assert.deepEqual(edited.find((item) => item.id === habitId), {
      id: habitId,
      name: 'E2E Привычка изменена',
      type: 'number',
      unit: 'раз',
      goal: 7,
      time: null,
    });

    await page.click('#habits-edit-back');
    await visible(page, '#settings-view');
    await backToMainFromSettings(page);
    const day = await todayISO(page);
    const cell = page.locator(`input.cell-number[data-habit-id="${habitId}"][data-date="${day}"]`);
    await cell.fill('4');
    await cell.press('Tab');
    await waitForJson(page, 'youplanner.records', (records) => records?.[day]?.[habitId] === 4, day);
    assert.equal(await cell.inputValue(), '4', 'numeric value is visible before reload');

    await reloadReady(page);
    const persistedHabits = await readJson(page, 'youplanner.habits');
    assert.equal(persistedHabits.find((item) => item.id === habitId).name, 'E2E Привычка изменена');
    assert.equal(await page.locator(`#habits-tbody tr[data-habit-id="${habitId}"] .habit-name`).textContent(), 'E2E Привычка изменена');
    assert.equal(await page.locator(`input.cell-number[data-habit-id="${habitId}"][data-date="${day}"]`).inputValue(), '4');

    await gotoSettings(page);
    await page.click('#settings-edit-habits');
    await visible(page, '#habits-edit-view');
    await page.click(`li[data-habit-id="${habitId}"] .habit-row-head`);
    await visible(page, `li[data-habit-id="${habitId}"] .edit-delete`);
    await page.click(`li[data-habit-id="${habitId}"] .edit-delete`);
    assert.ok(dialogs.some((text) => text.includes('E2E Привычка изменена') && text.includes('все её записи')),
      'delete confirmation names the habit and its records');

    await waitForJson(page, 'youplanner.habits', (habits) => Array.isArray(habits) && !habits.some((item) => item.id === habitId), habitId);
    const afterDeleteRecords = await readJson(page, 'youplanner.records');
    assert.equal(afterDeleteRecords?.[day]?.[habitId], undefined, 'deleted habit record is removed');
    const tombstones = await readJson(page, 'youplanner.tombstones');
    assert.equal(typeof tombstones?.[habitId], 'number', 'habit deletion is represented by a tombstone');
    assert.ok(tombstones[habitId] > 0);

    await reloadReady(page);
    const afterReloadHabits = await readJson(page, 'youplanner.habits');
    assert.ok(!afterReloadHabits.some((item) => item.id === habitId), 'deleted habit does not resurrect');
    assert.equal(await page.locator(`#habits-tbody tr[data-habit-id="${habitId}"]`).count(), 0);
    const afterReloadRecords = await readJson(page, 'youplanner.records');
    assert.equal(afterReloadRecords?.[day]?.[habitId], undefined, 'deleted record stays absent after reload');
    assert.ok(await page.locator('#habits-tbody tr[data-habit-id="h6"]').count(), 'seed habit remains intact');
  });
}

/* 2. Qaza: done/undo -> reload -> manual missed prayer -> reload. */
async function qazaScenario(browser) {
  await runDomain(browser, 'qaza-crud', async ({ page }) => {
    await gotoQaza(page);
    const day = await page.evaluate(async () => {
      const qaza = await import('./js/data/qaza.js');
      return qaza.kazaDayFor(new Date());
    });
    const remaining = { fajr: 2, zuhr: 2, asr: 2, maghrib: 2, isha: 2 };

    await page.click('#qaza-done');
    const done = await waitForJson(page, 'youplanner.qaza', (qaza) => qaza?.remaining?.fajr === 1 && qaza?.cursor === 1);
    assert.equal(done.remaining.fajr, 1);
    assert.deepEqual(done.history, [{ namaz: 'fajr', date: day, source: 'done' }]);
    assert.deepEqual((await readJson(page, 'youplanner.qaza.log')).entries, [{ date: day, namaz: 'fajr', source: 'done' }]);
    assert.equal((await readJson(page, 'youplanner.records'))?.[day]?.h6, 1);
    assert.match(await page.textContent('#qaza-summary'), /Осталось всего:\s*9/);
    assert.equal((await page.locator('.qaza-row').filter({ hasText: 'Фаджр' }).locator('.qaza-count').textContent()).trim(), '1');
    assert.equal((await page.locator('.qaza-plan-item.is-current .qaza-plan-name').textContent()).trim(), 'Зухр');

    await page.click('#qaza-undo');
    const undone = await waitForJson(page, 'youplanner.qaza', (qaza) => qaza?.remaining?.fajr === 2 && qaza?.cursor === 0);
    assert.deepEqual(undone.remaining, remaining);
    assert.deepEqual(undone.history, []);
    assert.deepEqual((await readJson(page, 'youplanner.qaza.log')).entries, []);
    assert.equal((await readJson(page, 'youplanner.records'))?.[day]?.h6, 0);
    assert.match(await page.textContent('#qaza-summary'), /Осталось всего:\s*10/);

    await reloadReady(page);
    await gotoQaza(page);
    const afterUndoReload = await readJson(page, 'youplanner.qaza');
    assert.deepEqual(afterUndoReload.remaining, remaining);
    assert.equal(afterUndoReload.cursor, 0);
    assert.deepEqual(afterUndoReload.history, []);
    assert.deepEqual((await readJson(page, 'youplanner.qaza.log')).entries, []);
    assert.equal((await page.locator('.qaza-plan-item.is-current .qaza-plan-name').textContent()).trim(), 'Фаджр');

    await page.locator('#qaza-add label.qaza-add-option').filter({ hasText: 'Фаджр' }).click();
    await page.click('#qaza-add-btn');
    const manual = await waitForJson(page, 'youplanner.qaza', (qaza) => qaza?.remaining?.fajr === 3 && qaza?.cursor === 0);
    assert.equal(manual.remaining.fajr, 3);
    assert.deepEqual(manual.history, [{ namaz: 'fajr', date: day, source: 'manual' }]);
    assert.deepEqual((await readJson(page, 'youplanner.qaza.log')).entries, [{ date: day, namaz: 'fajr', source: 'manual' }]);
    assert.equal((await readJson(page, 'youplanner.records'))?.[day]?.h6, 0, 'manual miss does not increment completed count');
    assert.equal((await page.locator('.qaza-row').filter({ hasText: 'Фаджр' }).locator('.qaza-count').textContent()).trim(), '3');

    await reloadReady(page);
    await gotoQaza(page);
    const finalQaza = await readJson(page, 'youplanner.qaza');
    assert.equal(finalQaza.remaining.fajr, 3);
    assert.equal(finalQaza.cursor, 0);
    assert.deepEqual(finalQaza.history, [{ namaz: 'fajr', date: day, source: 'manual' }]);
    assert.deepEqual((await readJson(page, 'youplanner.qaza.log')).entries, [{ date: day, namaz: 'fajr', source: 'manual' }]);
    assert.match(await page.textContent('#qaza-summary'), /Осталось всего:\s*11/);
  });
}

/* 3. Fast: first-run init -> done -> add -> reload -> edit -> reload. */
async function fastScenario(browser) {
  await runDomain(browser, 'fast-crud', async ({ page }) => {
    await gotoFast(page);
    await visible(page, '#fast-init');
    await page.fill('#fast-init-value', '4');
    await page.click('#fast-init-save');
    await visible(page, '#fast-main');
    const day = await todayISO(page);
    const expectedHistory = (extra) => [
      { date: day, count: 4, source: 'set' },
      ...extra,
    ];

    let fast = await waitForJson(page, 'youplanner.qaza.fast', (value) => value?.remaining === 4);
    assert.deepEqual(fast, { version: 1, remaining: 4, history: expectedHistory([]) });
    assert.match(await page.textContent('#fast-remaining'), /Ураза: осталось 4 дня/);

    await page.click('#fast-done');
    fast = await waitForJson(page, 'youplanner.qaza.fast', (value) => value?.remaining === 3);
    assert.deepEqual(fast.history, expectedHistory([{ date: day, count: 1, source: 'done' }]));
    assert.match(await page.textContent('#fast-remaining'), /Ураза: осталось 3 дня/);

    await page.click('#fast-add');
    await visible(page, '#fast-init');
    await page.fill('#fast-init-value', '2');
    await page.click('#fast-init-save');
    fast = await waitForJson(page, 'youplanner.qaza.fast', (value) => value?.remaining === 5);
    assert.deepEqual(fast.history, expectedHistory([
      { date: day, count: 1, source: 'done' },
      { date: day, count: 2, source: 'add' },
    ]));
    assert.match(await page.textContent('#fast-remaining'), /Ураза: осталось 5 дней/);

    await reloadReady(page);
    await gotoFast(page);
    fast = await readJson(page, 'youplanner.qaza.fast');
    assert.equal(fast.remaining, 5);
    assert.deepEqual(fast.history, expectedHistory([
      { date: day, count: 1, source: 'done' },
      { date: day, count: 2, source: 'add' },
    ]));
    assert.match(await page.textContent('#fast-remaining'), /Ураза: осталось 5 дней/);

    await page.click('#fast-edit');
    await visible(page, '#fast-init');
    await page.fill('#fast-init-value', '3');
    await page.click('#fast-init-save');
    fast = await waitForJson(page, 'youplanner.qaza.fast', (value) => value?.remaining === 3 && value?.history?.length === 4);
    assert.deepEqual(fast, {
      version: 1,
      remaining: 3,
      history: expectedHistory([
        { date: day, count: 1, source: 'done' },
        { date: day, count: 2, source: 'add' },
        { date: day, count: 3, source: 'set' },
      ]),
    });

    await reloadReady(page);
    await gotoFast(page);
    assert.deepEqual(await readJson(page, 'youplanner.qaza.fast'), fast);
    assert.match(await page.textContent('#fast-remaining'), /Ураза: осталось 3 дня/);
  });
}

/* 4. Sleep: real UI inputs -> debounce flush -> exact core/history/DOM reload. */
async function sleepScenario(browser) {
  await runDomain(browser, 'sleep-persisted', async ({ page }) => {
    await gotoSettings(page);
    await page.click('#settings-sleep');
    await visible(page, '#sleep-view');
    await page.fill('#sleep-bed', '23:00');
    await page.fill('#sleep-fall', '20');
    await page.fill('#sleep-wake', '06:30');
    await page.uncheck('#sleep-on-plan');
    await visible(page, '#sleep-real-wake');
    await page.fill('#sleep-real-wake', '06:40');
    await page.check('#sleep-excluded');
    assert.equal((await page.textContent('.sleep-alarm')).trim(), 'Будильник: 05:20');
    assert.equal((await page.textContent('.sleep-actual')).trim(), 'В историю: 06:40 (по факту)');
    assert.equal((await page.textContent('.sleep-duration')).trim(), 'Сон: 7 ч 20 мин');

    // Back is the explicit flush point for the 500 ms debounced save.
    await page.click('#sleep-back');
    await visible(page, '#settings-view');
    const expectedCore = {
      version: 4,
      bed: '23:00',
      fall: 20,
      wake: '06:30',
      actualWake: '06:30',
      sleepMin: 430,
      realWake: '06:40',
      realSleepMin: 440,
      excluded: true,
    };
    const day = await todayISO(page);
    const sleep = await waitForJson(page, 'youplanner.sleep', (value) => value?.realWake === '06:40' && value?.excluded === true);
    const { history, ...core } = sleep;
    const { version: _version, ...historyCore } = expectedCore;
    const expectedEntry = { date: day, ...historyCore };
    assert.deepEqual(core, expectedCore);
    assert.deepEqual(history, [expectedEntry]);

    await reloadReady(page);
    await gotoSettings(page);
    await page.click('#settings-sleep');
    await visible(page, '#sleep-view');
    const persisted = await readJson(page, 'youplanner.sleep');
    const { history: persistedHistory, ...persistedCore } = persisted;
    assert.deepEqual(persistedCore, expectedCore);
    assert.deepEqual(persistedHistory, [expectedEntry]);
    assert.equal(await page.inputValue('#sleep-bed'), '23:00');
    assert.equal(await page.inputValue('#sleep-fall'), '20');
    assert.equal(await page.inputValue('#sleep-wake'), '06:30');
    assert.equal(await page.isChecked('#sleep-follow-rec'), false);
    assert.equal(await page.isChecked('#sleep-on-plan'), false);
    assert.equal(await page.inputValue('#sleep-real-wake'), '06:40');
    assert.equal(await page.isChecked('#sleep-excluded'), true);
    assert.equal((await page.textContent('.sleep-actual')).trim(), 'В историю: 06:40 (по факту)');
    assert.equal((await page.textContent('.sleep-duration')).trim(), 'Сон: 7 ч 20 мин');
  });
}

/* 5. Prayer: manual coordinates -> settings -> synthetic geolocation -> reload. */
async function prayerScenario(browser) {
  await runDomain(browser, 'prayer-settings-persisted', async ({ page }) => {
    await gotoPrayer(page);
    await visible(page, '#prayer-welcome');
    await page.fill('#prayer-lat', '43.38085');
    await page.fill('#prayer-lng', '45.83479');
    await page.click('#prayer-save');
    await visible(page, '#prayer-times');
    assert.deepEqual(await readJson(page, 'youplanner.prayer'), {
      lat: 43.38085,
      lng: 45.83479,
      madhhab: 'shafi',
      method: 'dum-chr',
    });

    await gotoPrayerSettings(page);
    await visible(page, '#prayer-settings-view');
    await page.locator('#prayer-madhhab label').filter({ hasText: 'Ханафитский' }).click();
    await page.locator('#prayer-method label').filter({ hasText: 'Астрономический' }).click();
    await page.click('#prayer-refresh');
    const refreshed = await waitForJson(page, 'youplanner.prayer', (value) => value?.lat === 55.75166 && value?.lng === 37.61786);
    assert.deepEqual(refreshed, {
      lat: 55.75166,
      lng: 37.61786,
      madhhab: 'hanafi',
      method: 'astro',
    });
    assert.match(await page.textContent('#prayer-coords'), /55\.75166/);
    assert.match(await page.textContent('#prayer-coords'), /37\.61786/);

    await reloadReady(page);
    await gotoPrayerSettings(page);
    const saved = await readJson(page, 'youplanner.prayer');
    assert.deepEqual(saved, refreshed);
    assert.equal(await page.isChecked('#prayer-madhhab input[name="prayer-madhhab"][value="hanafi"]'), true);
    assert.equal(await page.isChecked('#prayer-method input[name="prayer-method"][value="astro"]'), true);
    assert.match(await page.textContent('#prayer-coords'), /55\.75166/);
    assert.match(await page.textContent('#prayer-coords'), /37\.61786/);

    await page.click('#prayer-settings-back');
    await visible(page, '#settings-view');
    await backToMainFromSettings(page);
    await gotoPrayer(page);
    await page.click('#prayer-show-all');
    const expectedTimes = await page.evaluate(async (prayer) => {
      const module = await import('./js/data/prayer.js');
      const view = await import('./js/ui/prayer-view.js');
      const times = module.prayerTimes(
        module.prayerDateISO(new Date()), prayer.lat, prayer.lng, prayer.madhhab, prayer.method,
      );
      return Object.fromEntries(module.PRAYER_ORDER.map((key) => [key, view.prayerClock(module.prayerRound(times[key]))]));
    }, saved);
    assert.equal(await page.locator('#prayer-list .prayer-row').count(), 6);
    for (const [name, expected] of Object.entries(expectedTimes)) {
      const actual = (await page.locator(`#prayer-list [data-prayer="${name}"] .prayer-row-time`).textContent()).trim();
      assert.equal(actual, expected, `prayer time ${name}`);
    }
  });
}

/* 6. Schedule: add -> delete/add as update -> reload -> delete -> reload. */
async function readScheduleDom(page) {
  return page.evaluate(() => ({
    times: Array.from(document.querySelectorAll('#schedule-list .schedule-time'), (node) => node.textContent.trim()),
    texts: Array.from(document.querySelectorAll('#schedule-list .schedule-text'), (node) => node.textContent.trim()),
  }));
}

async function scheduleScenario(browser) {
  await runDomain(browser, 'schedule-crud', async ({ page }) => {
    const initial = {
      weekday: [{ time: '06:00', text: 'Синтетический якорь' }],
      weekend: [],
      fasting: [],
      physical: [],
    };
    await gotoSchedule(page);
    assert.deepEqual(await readScheduleDom(page), {
      times: ['06:00'],
      texts: ['Синтетический якорь'],
    });
    assert.deepEqual(await readJson(page, 'youplanner.schedule'), initial);

    await openScheduleEditor(page);
    await page.fill('#schedule-add-time', '07:30');
    await page.fill('#schedule-add-text', 'E2E Работа');
    await page.click('#schedule-add-form button[type="submit"]');
    const added = await waitForJson(page, 'youplanner.schedule', (value) => value?.weekday?.some((item) => item.text === 'E2E Работа'));
    assert.deepEqual(added, {
      ...initial,
      weekday: [
        { time: '06:00', text: 'Синтетический якорь' },
        { time: '07:30', text: 'E2E Работа' },
      ],
    });

    // There is no separate inline editor; delete + add is the real update path.
    const addedRow = page.locator('#schedule-edit-list li').filter({ hasText: 'E2E Работа' });
    await addedRow.locator('.delete-schedule-item').click();
    await waitForJson(page, 'youplanner.schedule', (value) => !value?.weekday?.some((item) => item.text === 'E2E Работа'));
    await page.fill('#schedule-add-time', '08:15');
    await page.fill('#schedule-add-text', 'E2E Работа обновлена');
    await page.click('#schedule-add-form button[type="submit"]');
    const updated = await waitForJson(page, 'youplanner.schedule', (value) => value?.weekday?.some((item) => item.text === 'E2E Работа обновлена'));
    assert.deepEqual(updated, {
      ...initial,
      weekday: [
        { time: '06:00', text: 'Синтетический якорь' },
        { time: '08:15', text: 'E2E Работа обновлена' },
      ],
    });

    await page.click('#schedule-edit-back');
    await visible(page, '#settings-view');
    await backToMainFromSettings(page);
    await gotoSchedule(page);
    assert.deepEqual(await readScheduleDom(page), {
      times: ['06:00', '08:15'],
      texts: ['Синтетический якорь', 'E2E Работа обновлена'],
    });

    await reloadReady(page);
    await gotoSchedule(page);
    assert.deepEqual(await readJson(page, 'youplanner.schedule'), updated);
    assert.deepEqual(await readScheduleDom(page), {
      times: ['06:00', '08:15'],
      texts: ['Синтетический якорь', 'E2E Работа обновлена'],
    });

    await openScheduleEditor(page);
    const updatedRow = page.locator('#schedule-edit-list li').filter({ hasText: 'E2E Работа обновлена' });
    await updatedRow.locator('.delete-schedule-item').click();
    await waitForJson(page, 'youplanner.schedule', (value) => value?.weekday?.length === 1);
    assert.deepEqual(await readJson(page, 'youplanner.schedule'), initial);

    await reloadReady(page);
    await gotoSchedule(page);
    assert.deepEqual(await readJson(page, 'youplanner.schedule'), initial);
    assert.deepEqual(await readScheduleDom(page), {
      times: ['06:00'],
      texts: ['Синтетический якорь'],
    });
  });
}

/* 7. Matrix: create -> move/priority -> done/reload -> archive -> purge/reload. */
async function matrixScenario(browser) {
  await runDomain(browser, 'matrix-crud-envelope', async ({ page }) => {
    const title = 'E2E Матрица';
    const notes = 'синтетическое описание';
    await gotoMatrix(page);
    await page.click('.matrix-card-add[aria-label="Добавить задачу: Не срочно и не важно"]');
    await visible(page, '.matrix-sheet.is-composer');
    await page.fill('.matrix-sheet.is-composer textarea.matrix-composer-title[name="title"]', title);
    await page.fill('.matrix-sheet.is-composer input.matrix-composer-notes[name="notes"]', notes);
    await page.click('.matrix-sheet.is-composer button.matrix-send[type="submit"][aria-label="Добавить задачу"]');
    await page.waitForSelector('.matrix-sheet.is-composer', { state: 'detached', timeout: 8000 });

    const tasks = await waitForJson(page, 'youplanner.matrix.tasks', (items) => Array.isArray(items) && items.some((item) => item.title === title));
    const task = tasks.find((item) => item.title === title);
    assert.ok(task && task.id, 'matrix UI created a task id');
    const taskId = task.id;
    let envelope = await readJson(page, 'youplanner.planner.v1');
    assert.equal(envelope.snapshot.entries[taskId].fields.title.value, title);
    assert.equal(envelope.snapshot.entries[taskId].fields.notes.value, notes);
    assert.equal(envelope.snapshot.entries[taskId].fields.completion.value.done, false);
    assert.equal(envelope.snapshot.tombstones[taskId], undefined);
    assert.equal(await page.locator(`.q-q4 .matrix-task[data-task-id="${taskId}"] .matrix-task-title`).textContent(), title);

    await page.click(`.matrix-task[data-task-id="${taskId}"] .matrix-task-move`);
    await visible(page, '.matrix-sheet.is-move');
    await page.click('.matrix-sheet.is-move .matrix-sheet-item[data-quadrant="q2"]');
    await page.waitForSelector('.matrix-sheet.is-move', { state: 'detached', timeout: 8000 });
    const moved = await waitForJson(page, 'youplanner.matrix.tasks', (items) => items.find((item) => item.id === taskId)?.priority === 2, taskId);
    assert.equal(moved.find((item) => item.id === taskId).priority, 2);
    assert.equal(await page.locator(`.q-q2 .matrix-task[data-task-id="${taskId}"] .matrix-task-title`).textContent(), title);
    assert.equal(await page.locator(`.q-q4 .matrix-task[data-task-id="${taskId}"]`).count(), 0);
    envelope = await readJson(page, 'youplanner.planner.v1');
    assert.equal(envelope.snapshot.entries[taskId].fields.priority.value, 2);

    await page.click(`.matrix-task[data-task-id="${taskId}"] .matrix-check`);
    const done = await waitForJson(page, 'youplanner.matrix.tasks', (items) => items.find((item) => item.id === taskId)?.done === true, taskId);
    const doneTask = done.find((item) => item.id === taskId);
    assert.equal(typeof doneTask.doneAt, 'string');
    assert.ok(Number.isFinite(Date.parse(doneTask.doneAt)));
    assert.equal(await page.locator(`.matrix-task[data-task-id="${taskId}"]`).count(), 0, 'done task is hidden in active grid');
    envelope = await readJson(page, 'youplanner.planner.v1');
    assert.equal(envelope.snapshot.entries[taskId].fields.completion.value.done, true);

    await reloadReady(page);
    await gotoMatrix(page);
    assert.equal((await readJson(page, 'youplanner.matrix.tasks')).find((item) => item.id === taskId).done, true);
    assert.equal(await page.locator(`.matrix-task[data-task-id="${taskId}"]`).count(), 0);
    const doneToggle = page.locator('.matrix-toolbar-done');
    assert.equal(await doneToggle.getAttribute('aria-pressed'), 'false');
    await doneToggle.click();
    assert.equal(await doneToggle.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator(`.matrix-task[data-task-id="${taskId}"].is-done .matrix-task-title`).textContent(), title);

    await page.click(`.matrix-task[data-task-id="${taskId}"] .matrix-task-move`);
    await visible(page, '.matrix-sheet.is-move');
    await page.click('.matrix-sheet.is-move .matrix-sheet-item.is-archive');
    await page.waitForSelector('.matrix-sheet.is-move', { state: 'detached', timeout: 8000 });
    const archived = await waitForJson(page, 'youplanner.matrix.tasks', (items) => items.find((item) => item.id === taskId)?.archived === true, taskId);
    assert.equal(archived.find((item) => item.id === taskId).archived, true);
    assert.equal(await page.locator(`.matrix-task[data-task-id="${taskId}"]`).count(), 0, 'archived task leaves active grid');

    await page.click('.matrix-toolbar-archive');
    const archiveRow = page.locator(`.matrix-task.is-archive[data-task-id="${taskId}"]`);
    await archiveRow.waitFor({ state: 'visible', timeout: 8000 });
    assert.equal(await archiveRow.locator('.matrix-task-title').textContent(), title);
    await archiveRow.locator('.matrix-act.is-danger').click();
    await visible(page, '.matrix-confirm');
    await page.click('.matrix-confirm-accept.is-danger');
    await page.waitForSelector('.matrix-confirm', { state: 'detached', timeout: 8000 });
    await waitForJson(page, 'youplanner.matrix.tasks', (items) => Array.isArray(items) && !items.some((item) => item.id === taskId), taskId);
    envelope = await readJson(page, 'youplanner.planner.v1');
    assert.equal(envelope.snapshot.entries[taskId], undefined, 'purged entry is removed from planner envelope');
    assert.ok(envelope.snapshot.tombstones[taskId], 'purge creates an envelope tombstone');

    await reloadReady(page);
    await gotoMatrix(page);
    await page.click('.matrix-toolbar-archive');
    assert.equal(await page.locator(`.matrix-task.is-archive[data-task-id="${taskId}"]`).count(), 0, 'purged task does not resurrect');
    assert.deepEqual(await readJson(page, 'youplanner.matrix.tasks'), []);
    envelope = await readJson(page, 'youplanner.planner.v1');
    assert.equal(envelope.snapshot.entries[taskId], undefined);
    assert.ok(envelope.snapshot.tombstones[taskId]);
  });
}

async function main() {
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(PORT, '127.0.0.1', resolveListen);
  });
  console.log('▶ YouPlanner entities-crud-e2e (hermetic)');
  const browser = await chromium.launch({ headless: true });
  try {
    await step('1. Привычка: create/edit/record/reload/delete/tombstone', () => habitScenario(browser));
    await step('2. Каза: done/undo/reload/manual add/reload', () => qazaScenario(browser));
    await step('3. Ураза: init/done/add/reload/edit/reload', () => fastScenario(browser));
    await step('4. Сон: параметры/факт/flush/reload/history', () => sleepScenario(browser));
    await step('5. Молитвы: координаты/мазхаб/метод/geolocation/reload', () => prayerScenario(browser));
    await step('6. Расписание: add/update/reload/delete/reload', () => scheduleScenario(browser));
    await step('7. Матрица: create/move/done/reload/archive/purge/reload/envelope', () => matrixScenario(browser));
  } finally {
    await browser.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  console.log(`  Network: local=${networkTotals.local}, firebase=${networkTotals.firebase}, auth=${networkTotals.auth}, blocked=${networkTotals.blocked}`);
  return { passed, failed };
}

const result = await main().catch((error) => {
  failed++;
  console.error('  FAIL  test infrastructure');
  console.error(String(error && error.stack || error));
  return { passed, failed };
});
console.log(`Итог: ${result.passed} PASS, ${result.failed} FAIL`);
process.exit(result.failed ? 1 : 0);
