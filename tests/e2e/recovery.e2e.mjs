import { chromium } from 'playwright';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 8940;
const BASE = `http://127.0.0.1:${PORT}`;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  const file = resolve(ROOT, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
  if (file !== ROOT && !file.startsWith(ROOT + sep)) {
    res.writeHead(403); res.end(); return;
  }
  try {
    let body = await readFile(file);
    if (url.pathname === '/sw.js' && url.searchParams.has('e2e-update')) {
      const source = body.toString('utf8');
      const marker = "const CACHE = 'youplanner-v71';";
      assert.ok(source.includes(marker), 'не найден текущий CACHE в sw.js');
      body = Buffer.from(source.replace(marker, "const CACHE = 'youplanner-v71-e2e';"), 'utf8');
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': url.pathname === '/sw.js' ? 'no-store' : 'no-cache',
    });
    res.end(body);
  } catch (error) {
    res.writeHead(404); res.end('not found');
  }
});

function createRtdb() {
  const nodes = new Map();
  const etags = new Map();
  const revisions = new Map();
  const requests = [];
  const rootKey = new URL('https://youplanner-5c2f5-default-rtdb.firebaseio.com/youplanner-d8aaea12-60e6-4ac9-973c-46c19b387cd9.json').pathname.replace(/\.json$/, '');

  function keyOf(url) {
    return new URL(url).pathname.replace(/\.json$/, '');
  }
  function etagOf(key) {
    if (!etags.has(key)) etags.set(key, '"0"');
    return etags.get(key);
  }
  function nextEtag(key) {
    const next = (revisions.get(key) || 0) + 1;
    revisions.set(key, next);
    const value = `"${next}"`;
    etags.set(key, value);
    return value;
  }
  function log(route, status, body) {
    requests.push({
      method: route.request().method(),
      url: route.request().url(),
      key: keyOf(route.request().url()),
      status,
      at: Date.now(),
      body,
    });
  }
  function fulfill(route, status, body, headers = {}) {
    log(route, status, body);
    return route.fulfill({
      status,
      contentType: 'application/json',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }
  return {
    requests,
    rootKey,
    readRoot() {
      const raw = nodes.get(rootKey);
      return raw ? JSON.parse(raw) : null;
    },
    seedRoot(value) {
      nodes.set(rootKey, JSON.stringify(value));
      nextEtag(rootKey);
    },
    async handle(route) {
      const key = keyOf(route.request().url());
      const method = route.request().method();
      if (method === 'GET') {
        const raw = nodes.has(key) ? nodes.get(key) : 'null';
        return fulfill(route, 200, raw, { ETag: etagOf(key), 'Cache-Control': 'no-store' });
      }
      if (method === 'PUT') {
        const expected = route.request().headers()['if-match'];
        if (expected && expected !== etagOf(key)) {
          return fulfill(route, 412, { error: 'ETag mismatch' });
        }
        const body = route.request().postData() || 'null';
        JSON.parse(body);
        nodes.set(key, body);
        return fulfill(route, 200, body, { ETag: nextEtag(key) });
      }
      if (method === 'DELETE') {
        nodes.delete(key);
        nextEtag(key);
        return fulfill(route, 200, 'null');
      }
      return fulfill(route, 405, { error: 'unsupported method' });
    },
    async waitForRootPut(predicate, timeout = 15000, since = 0) {
      const deadline = Date.now() + timeout;
      for (;;) {
        const hit = requests.find((request) =>
          request.method === 'PUT' && request.key === rootKey &&
          request.status === 200 && request.at >= since && predicate(JSON.parse(request.body)));
        if (hit) return JSON.parse(hit.body);
        if (Date.now() >= deadline) {
          throw new Error(`нужный PUT корня не пришёл за ${timeout} мс: ` +
            JSON.stringify(requests.slice(-8).map(({ method, key, status }) => ({ method, key, status }))));
        }
        await new Promise((done) => setTimeout(done, 100));
      }
    },
  };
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
    console.error(`  FAIL  ${name}\n        ${error.message.split('\n').slice(0, 8).join('\n        ')}`);
  }
}

function localSeed(corrupt = false) {
  return {
    corrupt,
    habits: corrupt ? '{{{' : JSON.stringify([
      { id: 'h1', name: 'Чтение', type: 'boolean', unit: '', goal: null },
    ]),
    records: corrupt ? 'null' : '{}',
    migrations: JSON.stringify({ press: true }),
  };
}

async function newPage(browser, { rtdb = createRtdb(), seed = true, corrupt = false } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1200, height: 800 },
    locale: 'ru-RU',
    serviceWorkers: 'allow',
  });
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(BASE)) return route.continue();
    if (/firebaseio\.com|firebase\.google\.com|securetoken\.googleapis\.com|identitytoolkit\.googleapis\.com/.test(url)) {
      if (/firebaseio\.com/.test(url)) return rtdb.handle(route);
      return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Unauthorized request."}' });
    }
    return route.abort();
  });
  if (seed) {
    await context.addInitScript((values) => {
      if (localStorage.getItem('youplanner.recovery-seeded') === '1') return;
      localStorage.setItem('youplanner.habits', values.habits);
      localStorage.setItem('youplanner.records', values.records);
      localStorage.setItem('youplanner.migrations', values.migrations);
      localStorage.setItem('youplanner.recovery-seeded', '1');
    }, localSeed(corrupt));
  }
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#habits-table', { timeout: 15000 });
  return { context, page, rtdb, errors };
}

async function waitForController(page, fragment = '') {
  await page.waitForFunction((scriptFragment) => {
    const controller = navigator.serviceWorker.controller;
    return controller && (!scriptFragment || controller.scriptURL.includes(scriptFragment));
  }, fragment, { timeout: 15000 });
}

async function addOfflineHabit(page, name) {
  await page.click('#settings-btn');
  await page.click('#settings-edit-habits');
  await page.waitForSelector('#habits-edit-view:not([hidden])');
  await page.click('#habits-edit-add');
  await page.waitForSelector('#habit-modal:not([hidden])');
  await page.fill('#form-name', name);
  await page.click('#habit-form button[type=submit]');
  await page.click('#modal-close');
  await page.click('#habits-edit-back');
  await page.click('#settings-back');
  await page.waitForSelector('#main:not([hidden])');
}

async function main() {
  await new Promise((done) => server.listen(PORT, done));
  const browser = await chromium.launch({ headless: true });
  console.log('▶ YouPlanner recovery-e2e (:8940)');

  await step('1. PWA: установка, холодный офлайн-reload и локальная отметка переживают перезапуск', async () => {
    const { context, page, errors } = await newPage(browser);
    try {
      await page.evaluate(() => navigator.serviceWorker.ready);
      await waitForController(page);
      const state = await page.evaluate(async () => {
        const keys = await caches.keys();
        const current = await caches.open('youplanner-v71');
        const requests = await current.keys();
        return {
          keys,
          controller: navigator.serviceWorker.controller.scriptURL,
          hasShell: !!(await current.match('/index.html')),
          cachedUrls: requests.map((request) => request.url),
          cachedMethods: requests.map((request) => request.method),
        };
      });
      assert.equal(state.controller, `${BASE}/sw.js`);
      assert.ok(state.keys.includes('youplanner-v71'), `нет текущего кэша: ${state.keys.join(', ')}`);
      assert.equal(state.hasShell, true, 'оболочка index.html не попала в precache');
      assert.equal(state.cachedUrls.some((url) => /firebaseio\.com|googleapis\.com/.test(url)), false,
        'секретные/сетевые ответы попали в Cache Storage');
      assert.equal(state.cachedMethods.every((method) => method === 'GET'), true,
        'в Cache Storage попал не-GET');

      await context.setOffline(true);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#habits-table', { timeout: 15000 });
      const cell = page.locator('#habits-tbody input.cell-check').first();
      const date = await cell.getAttribute('data-date');
      await cell.click();
      assert.equal(await cell.isChecked(), true, 'офлайн-отметка не встала');
      await page.waitForTimeout(300);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#habits-table', { timeout: 15000 });
      const stored = await page.evaluate((markDate) => ({
        records: JSON.parse(localStorage.getItem('youplanner.records') || '{}'),
        habits: JSON.parse(localStorage.getItem('youplanner.habits') || '[]'),
      }), date);
      assert.equal(stored.records[date]?.h1, true, 'офлайн-отметка потерялась после reload');
      assert.ok(stored.habits.some((habit) => habit.id === 'h1'), 'привычка потерялась после offline-reload');
      assert.deepEqual(errors, [], `pageerror: ${errors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  await step('2. PWA: новое поколение Service Worker активируется и удаляет старый кэш', async () => {
    const { context, page, errors } = await newPage(browser);
    try {
      await page.evaluate(() => navigator.serviceWorker.ready);
      await waitForController(page);
      await page.evaluate(async () => {
        const stale = await caches.open('youplanner-v-old');
        await stale.put('/index.html', new Response('stale'));
      });
      await page.evaluate(() => navigator.serviceWorker.register('./sw.js?e2e-update=1', {
        updateViaCache: 'none',
      }));
      await waitForController(page, 'e2e-update=1');
      const cleanupDeadline = Date.now() + 15000;
      let cacheKeys = [];
      do {
        cacheKeys = await page.evaluate(() => caches.keys());
        if (cacheKeys.length === 1 && cacheKeys[0] === 'youplanner-v71-e2e') break;
        await new Promise((done) => setTimeout(done, 100));
      } while (Date.now() < cleanupDeadline);
      const state = await page.evaluate(async () => ({
        keys: await caches.keys(),
        hasShell: !!(await caches.match('/index.html')),
        controller: navigator.serviceWorker.controller.scriptURL,
      }));
      assert.deepEqual(state.keys, ['youplanner-v71-e2e'], `остались лишние кэши: ${state.keys.join(', ')}`);
      assert.equal(state.hasShell, true, 'новое поколение не содержит оболочку');
      assert.match(state.controller, /e2e-update=1$/);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#habits-table', { timeout: 15000 });
      assert.deepEqual(errors, [], `pageerror: ${errors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  await step('3. Recovery: офлайн-правка после reload доезжает и сливается со свежим серверным снимком', async () => {
    const { context, page, rtdb, errors } = await newPage(browser);
    try {
      const initial = await rtdb.waitForRootPut(() => true);
      assert.ok(initial.habits.some((habit) => habit.id === 'h1'), 'стартовая привычка не опубликована');
      await page.evaluate(() => navigator.serviceWorker.ready);
      await waitForController(page);
      await context.setOffline(true);
      await addOfflineHabit(page, 'После перезапуска');
      const cell = page.locator('#habits-tbody input.cell-check').first();
      const date = await cell.getAttribute('data-date');
      await cell.click();
      assert.equal(await cell.isChecked(), true, 'офлайн-отметка не сохранилась в UI');
      await page.waitForTimeout(1800);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#habits-table', { timeout: 15000 });
      const beforeOnline = await page.evaluate(() => ({
        habits: JSON.parse(localStorage.getItem('youplanner.habits') || '[]'),
        records: JSON.parse(localStorage.getItem('youplanner.records') || '{}'),
      }));
      assert.ok(beforeOnline.habits.some((habit) => habit.name === 'После перезапуска'),
        'офлайн-привычка исчезла после перезапуска');
      assert.equal(beforeOnline.records[date]?.h1, true, 'офлайн-отметка исчезла после перезапуска');

      const remote = rtdb.readRoot();
      const remoteTs = Date.now() + 100;
      remote.habits.push({ id: 'h-server', name: 'Свежая с другого устройства', type: 'boolean', unit: '', goal: null });
      remote.updatedAt = remoteTs;
      remote.sectionTs = { ...(remote.sectionTs || {}), habits: remoteTs };
      rtdb.seedRoot(remote);

      await context.setOffline(false);
      const sentAt = Date.now();
      const sent = await rtdb.waitForRootPut((body) =>
        body.habits.some((habit) => habit.name === 'После перезапуска') &&
        body.habits.some((habit) => habit.id === 'h-server'), 20000, sentAt);
      assert.equal(sent.records[date]?.h1, true, 'офлайн-отметка не вошла в опубликованный снимок');
      assert.equal(rtdb.readRoot().habits.length, sent.habits.length, 'сервер получил не то тело PUT');

      const second = await newPage(browser, { rtdb, seed: false });
      try {
        await second.page.waitForFunction(() => Array.from(document.querySelectorAll('#habits-tbody .habit-name'))
          .some((node) => node.textContent.includes('После перезапуска')), null, { timeout: 15000 });
        await second.page.waitForFunction(() => Array.from(document.querySelectorAll('#habits-tbody .habit-name'))
          .some((node) => node.textContent.includes('Свежая с другого устройства')), null, { timeout: 15000 });
        const received = await second.page.evaluate((markDate) => ({
          habits: JSON.parse(localStorage.getItem('youplanner.habits') || '[]'),
          records: JSON.parse(localStorage.getItem('youplanner.records') || '{}'),
        }), date);
        assert.ok(received.habits.some((habit) => habit.name === 'После перезапуска'));
        assert.ok(received.habits.some((habit) => habit.id === 'h-server'));
        assert.equal(received.records[date]?.h1, true, 'новый клиент не получил отметку');
        assert.deepEqual(second.errors, [], `pageerror нового клиента: ${second.errors.join(' | ')}`);
      } finally {
        await second.context.close();
      }
      assert.deepEqual(errors, [], `pageerror: ${errors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  await step('4. Повреждённый localStorage восстанавливается из корректного облачного снимка', async () => {
    const rtdb = createRtdb();
    const date = new Date().toISOString().slice(0, 10);
    rtdb.seedRoot({
      habits: [{ id: 'h-cloud', name: 'Облачное восстановление', type: 'boolean', unit: '', goal: null }],
      records: { [date]: { 'h-cloud': true } },
      updatedAt: Date.now() + 100,
      sectionTs: { habits: Date.now() + 100, records: Date.now() + 100 },
    });
    const { context, page, errors } = await newPage(browser, { rtdb, corrupt: true });
    try {
      await page.waitForFunction(() => Array.from(document.querySelectorAll('#habits-tbody .habit-name'))
        .some((node) => node.textContent.includes('Облачное восстановление')), null, { timeout: 15000 });
      const restored = await page.evaluate(() => ({
        habits: JSON.parse(localStorage.getItem('youplanner.habits') || '[]'),
        records: JSON.parse(localStorage.getItem('youplanner.records') || '{}'),
      }));
      assert.ok(restored.habits.some((habit) => habit.id === 'h-cloud'), 'облачная привычка не восстановлена');
      assert.equal(restored.records[date]?.['h-cloud'], true, 'облачная отметка не восстановлена');
      assert.deepEqual(errors, [], `pageerror: ${errors.join(' | ')}`);
    } finally {
      await context.close();
    }
  });

  await browser.close();
  server.close();
  console.log(`\nИтог: ${passed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => { console.error('FATAL:', error); server.close(); process.exit(1); });
