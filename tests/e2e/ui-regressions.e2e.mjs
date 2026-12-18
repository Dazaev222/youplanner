import { chromium } from 'playwright';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 8938;
const BASE = `http://127.0.0.1:${PORT}`;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, BASE).pathname;
  const file = resolve(ROOT, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (file !== ROOT && !file.startsWith(ROOT + sep)) {
    res.writeHead(403); res.end(); return;
  }
  readFile(file).then((data) => {
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(data);
  }, () => { res.writeHead(404); res.end('not found'); });
});

let passed = 0;
let failed = 0;
async function step(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${error.message.split('\n').slice(0, 5).join('\n        ')}`);
  }
}

async function newPage(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ru-RU' });
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(BASE)) return route.continue();
    if (/firebaseio\.com/.test(url)) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
    }
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
  try {
    await page.waitForSelector('#habits-table', { timeout: 15000 });
  } catch (error) {
    const state = await page.evaluate(() => {
      const table = document.getElementById('habits-table');
      const main = document.getElementById('main');
      const rect = table && table.getBoundingClientRect();
      return {
        readyState: document.readyState,
        url: location.href,
        title: document.title,
        bodyStart: document.body && document.body.innerHTML.slice(0, 200),
        mainHidden: main && main.hidden,
        tableHidden: table && table.hidden,
        tableDisplay: table && getComputedStyle(table).display,
        rect: rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      };
    });
    throw new Error(`${error.message}\nstate: ${JSON.stringify(state)}\npageerror: ${errors.join(' | ')}\nconsole: ${consoleErrors.join(' | ')}`);
  }
  return { context, page, errors };
}

async function assertFileChooserByKey(page, selector, key) {
  const target = page.locator(selector);
  await target.waitFor({ state: 'visible' });
  const chooserPromise = page.waitForEvent('filechooser');
  await target.press(key);
  let chooser;
  try {
    chooser = await chooserPromise;
  } catch (error) {
    const state = await page.evaluate((selector) => {
      const target = document.querySelector(selector);
      const modal = document.getElementById('assistant-key-modal');
      const input = document.getElementById(target.getAttribute('for'));
      return {
        active: document.activeElement && document.activeElement.id,
        targetTabIndex: target && target.tabIndex,
        targetDisabled: target && target.classList.contains('is-disabled'),
        inputDisabled: input && input.disabled,
        modalHidden: modal && modal.hidden,
        modalOpen: modal && modal.open,
      };
    }, selector);
    throw new Error(`${selector} ${JSON.stringify(key)}: ${error.message}\nstate: ${JSON.stringify(state)}`);
  }
  assert.equal(await chooser.element().evaluate((node) => node.id),
    await target.getAttribute('for'), `${selector}: открыт не связанный input`);
  await chooser.setFiles([]);
}

async function main() {
  await new Promise((done) => server.listen(PORT, done));
  const browser = await chromium.launch({ headless: true });
  console.log('▶ YouPlanner ui-regressions-e2e');

  await step('1. Вложения ассистента открываются с Enter и Space', async () => {
    for (const key of ['Enter', 'Space']) {
      const { context, page, errors } = await newPage(browser);
      try {
        await page.click('#assistant-btn');
        await page.waitForFunction(() => !document.getElementById('assistant-view').hidden);
        if (await page.locator('#assistant-key-modal').isVisible()) await page.click('#assistant-key-cancel');
        for (const selector of ['#assistant-pdf-btn', '#assistant-image-btn']) {
          await assertFileChooserByKey(page, selector, key);
        }
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });

  await step('2. Загрузка фона открывается с Enter и Space', async () => {
    const { context, page, errors } = await newPage(browser);
    await page.click('#settings-btn');
    await assertFileChooserByKey(page, '.settings-bg-upload', 'Enter');
    await assertFileChooserByKey(page, '.settings-bg-upload', 'Space');
    assert.deepEqual(errors, []);
    await context.close();
  });

  await step('3. Шторка уровня целиком остаётся внутри широкого экрана', async () => {
    const { context, page, errors } = await newPage(browser);
    await page.locator('.cell-level-btn').first().click();
    await page.waitForSelector('#level-sheet:not([hidden])');
    const box = await page.locator('#level-sheet .sheet-panel').boundingBox();
    const viewport = page.viewportSize();
    assert.ok(box, 'панель шторки не отрисована');
    assert.ok(box.x >= -0.5, `панель ушла влево: x=${box.x}`);
    assert.ok(box.x + box.width <= viewport.width + 0.5,
      `панель вышла справо: right=${box.x + box.width}, viewport=${viewport.width}`);
    assert.ok(box.y >= -0.5 && box.y + box.height <= viewport.height + 0.5,
      `панель вышла за вертикальные границы: ${JSON.stringify(box)}`);
    assert.deepEqual(errors, []);
    await context.close();
  });

  await step('4. Сверка из Настроек не открывает недельную навигацию', async () => {
    const { context, page, errors } = await newPage(browser);
    await page.click('#settings-btn');
    await page.waitForFunction(() => document.getElementById('settings-view').hidden === false);
    await page.click('#settings-sync-now');
    await page.waitForFunction(() => document.getElementById('settings-sync-now').disabled === false);
    assert.equal(await page.locator('#week-nav').isVisible(), false,
      'недельная навигация показалась поверх Настроек');
    assert.deepEqual(errors, []);
    await context.close();
  });

  await browser.close();
  server.close();
  console.log(`\nИтог: ${passed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => { console.error('FATAL:', error); server.close(); process.exit(1); });
