import { chromium } from 'playwright';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 8939;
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
    console.error(`  FAIL  ${name}\n        ${error.message.split('\n').slice(0, 8).join('\n        ')}`);
  }
}

async function newPage(browser, width, seed = false, contextOptions = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, locale: 'ru-RU', ...contextOptions });
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(BASE)) return route.continue();
    if (/firebaseio\.com/.test(url)) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
    }
    return route.abort();
  });
  if (seed) {
    await context.addInitScript(() => {
      const history = Array.from({ length: 80 }, (_, index) => ({
        role: index % 2 ? 'assistant' : 'user',
        content: `Изолированная реплика ${index + 1}. `.repeat(index % 5 + 1),
      }));
      localStorage.setItem('youplanner.assistant_history', JSON.stringify(history));
      const due = new Date();
      due.setDate(due.getDate() + 1);
      const iso = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`;
      localStorage.setItem('youplanner.matrix.tasks', JSON.stringify([
        { id: 't1', title: 'Срочно и важно', priority: 3, due: iso },
        { id: 't2', title: 'Важно', priority: 3 },
        { id: 't3', title: 'Срочно', priority: 1, due: iso },
        { id: 't4', title: 'Позже', priority: 0 },
      ]));
    });
  }
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.stack || String(error)));
  await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#main', { state: 'visible', timeout: 15000 });
  return { context, page, errors };
}

async function openScreen(page, button, view) {
  await page.evaluate((selector) => document.querySelector(selector).click(), button);
  await page.waitForFunction((selector) => {
    const node = document.querySelector(selector);
    return node && !node.hidden;
  }, view);
}

async function switchView(page, view) {
  await page.evaluate(async (name) => {
    const module = await import('./js/app.js');
    module.switchAppView(name);
  }, view);
  await page.waitForFunction((selector) => !document.querySelector(selector).hidden,
    view === 'main' ? '#main' : `#${view}-view`);
}

async function surface(page, selector) {
  return page.evaluate(async (selector) => {
    const node = document.querySelector(selector);
    if (!node) return null;
    const wasHidden = node.hidden;
    node.hidden = false;
    await Promise.allSettled(node.getAnimations().map((animation) => animation.finished));
    const style = getComputedStyle(node);
    const result = {
      background: style.backgroundColor,
      radius: style.borderRadius,
      display: style.display,
      opacity: style.opacity,
      backdropFilter: style.backdropFilter,
    };
    node.hidden = wasHidden;
    return result;
  }, selector);
}

function colorChannels(value) {
  const channels = value.match(/[\d.]+/g).map(Number);
  if (channels.length === 3) channels.push(1);
  return channels;
}

async function assertOpaqueSurface(page, selector) {
  const style = await surface(page, selector);
  assert.ok(style, `отсутствует ${selector}`);
  assert.equal(colorChannels(style.background)[3], 1, `${selector} пропускает фон`);
  assert.equal(style.opacity, '1', `${selector} имеет opacity`);
  assert.equal(style.backdropFilter, 'none', `${selector} зависит от backdrop-filter`);
}

async function contrastReport(page, selectors) {
  return page.evaluate((selectors) => {
    const parse = (value) => {
      const numbers = value.match(/[\d.]+/g).map(Number);
      return { r: numbers[0], g: numbers[1], b: numbers[2], a: numbers[3] ?? 1 };
    };
    const luminance = ({ r, g, b }) => {
      const linear = [r, g, b].map((channel) => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    return selectors.map((selector) => {
      const node = document.querySelector(selector);
      if (!node) return { selector, missing: true };
      const style = getComputedStyle(node);
      let current = node;
      let background = { r: 255, g: 255, b: 255, a: 1 };
      const opacities = [];
      while (current) {
        const currentStyle = getComputedStyle(current);
        opacities.push(Number(currentStyle.opacity));
        const candidate = parse(currentStyle.backgroundColor);
        if (candidate.a > 0) { background = candidate; break; }
        current = current.parentElement;
      }
      const foreground = parse(style.color);
      const light = luminance(foreground);
      const dark = luminance(background);
      const ratio = (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05);
      return { selector, color: style.color, background: `rgb(${background.r}, ${background.g}, ${background.b})`, ratio, opacities };
    });
  }, selectors);
}

async function seedPhoto(page, preference) {
  await page.evaluate(async (preference) => {
    localStorage.setItem('youplanner.app_bg', JSON.stringify(preference));
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext('2d');
    const sky = ctx.createLinearGradient(0, 0, 0, 180);
    sky.addColorStop(0, '#dcecff');
    sky.addColorStop(1, '#ffffff');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 320, 180);
    ctx.fillStyle = '#202633';
    ctx.fillRect(20, 80, 70, 100);
    ctx.fillRect(115, 45, 90, 135);
    ctx.fillRect(230, 95, 65, 85);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('youplanner', 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('prefs')) request.result.createObjectStore('prefs');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('prefs', 'readwrite');
      tx.objectStore('prefs').put(blob, 'app-background-image');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, preference);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.body.classList.contains('has-app-bg'));
}

async function setDim(page, value) {
  await page.evaluate((value) => {
    const input = document.getElementById('settings-bg-dim');
    input.value = String(value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

async function main() {
  await new Promise((done) => server.listen(PORT, done));
  const browser = await chromium.launch({ headless: true });
  console.log('▶ YouPlanner readability-e2e');

  await step('1. Белый фон: содержательные поверхности плотные, текст контрастный', async () => {
    for (const width of [390, 768, 1440]) {
      const { context, page, errors } = await newPage(browser, width);
      try {
        assert.equal(await page.evaluate(() => document.body.classList.contains('has-app-bg')), false);
        assert.equal(await page.locator('#app-bg-scrim').evaluate((node) => getComputedStyle(node).display), 'none');
        await openScreen(page, '#settings-btn', '#settings-view');
        const selectors = [
          '#header', '#main', '#settings-view', '#stats-view', '#stats-qaza-view',
          '#stats-habits-view', '#stats-habit-view', '#stats-fast-view', '#stats-sleep-view',
          '#qaza-view', '#prayer-view', '#prayer-settings-view', '#fast-view', '#sleep-view',
          '#habits-edit-view', '#habits-archive-view', '#schedule-view', '#schedule-edit-view',
        ];
        for (const selector of selectors) {
          const style = await surface(page, selector);
          assert.ok(style, `${width}: отсутствует ${selector}`);
          assert.equal(style.background, 'rgb(255, 255, 255)', `${width}: ${selector} прозрачен поверх фото`);
          assert.equal(style.opacity, '1', `${width}: у ${selector} есть opacity`);
        }
        if (width === 390) {
          const tab = await surface(page, '#tab-bar');
          assert.equal(tab.background, 'rgb(255, 255, 255)', 'мобильная навигация полупрозрачна');
        }
        const report = await contrastReport(page, [
          '.settings-row.settings-version',
          '.settings-row.settings-owner-title',
          '.settings-owner-status',
          '.settings-bg-title',
          '.settings-chevron',
        ]);
        for (const item of report) {
          assert.equal(item.missing, undefined, `${width}: ${item.selector} отсутствует`);
          assert.ok(item.ratio >= 4.5, `${width}: ${item.selector} контраст ${item.ratio.toFixed(2)}`);
          assert.ok(item.opacities.every((value) => value === 1), `${width}: opacity предка ${item.selector}`);
        }
        const hidden = await page.evaluate(() => [
          '#assistant-view', '#harness-view', '#matrix-view', '#diary-view',
        ].map((selector) => ({ selector, display: getComputedStyle(document.querySelector(selector)).display })));
        for (const item of hidden) assert.equal(item.display, 'none', `${width}: ${item.selector} нарушает hidden`);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });

  await step('2. Фото: чёрный скрим, миграция 80→20, сохранение и сброс', async () => {
    for (const width of [390, 768, 1440]) {
      const { context, page, errors } = await newPage(browser, width);
      try {
        await seedPhoto(page, { dim: 80 });
        assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('youplanner.app_bg'))), { version: 2, dim: 20 });
        await openScreen(page, '#settings-btn', '#settings-view');
        assert.equal(await page.locator('#settings-bg-dim').inputValue(), '20');
        assert.equal(await page.locator('#settings-bg-dim-value').textContent(), '20%');
        assert.deepEqual(colorChannels(await page.locator('#app-bg-scrim').evaluate((node) => getComputedStyle(node).backgroundColor)), [0, 0, 0, 0.2]);
        const panelBefore = await surface(page, '#settings-view');
        for (const value of [0, 20, 100]) {
          await setDim(page, value);
          assert.equal(await page.locator('#settings-bg-dim-value').textContent(), `${value}%`);
          assert.deepEqual(colorChannels(await page.locator('#app-bg-scrim').evaluate((node) => getComputedStyle(node).backgroundColor)),
            [0, 0, 0, value / 100]);
          assert.deepEqual(await surface(page, '#settings-view'), panelBefore,
            `${width}: ползунок изменил светлую панель при dim=${value}`);
        }
        assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('youplanner.app_bg'))), { version: 2, dim: 100 });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.body.classList.contains('has-app-bg'));
        await openScreen(page, '#settings-btn', '#settings-view');
        assert.equal(await page.locator('#settings-bg-dim').inputValue(), '100', 'выбор не сохранился после перезапуска');
        page.once('dialog', (dialog) => dialog.accept());
        await page.click('#settings-bg-reset');
        await page.waitForFunction(() => !document.body.classList.contains('has-app-bg'));
        assert.equal(await page.evaluate(() => localStorage.getItem('youplanner.app_bg')), null);
        assert.equal(await page.locator('#app-bg-scrim').evaluate((node) => getComputedStyle(node).display), 'none');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });

  await step('3. Чат, ПК-агент и Матрица сохраняют рабочую геометрию', async () => {
    for (const width of [390, 768, 1440]) {
      const { context, page, errors } = await newPage(browser, width, true);
      try {
        await openScreen(page, '#assistant-btn', '#assistant-view');
        const chat = await page.evaluate(() => {
          const view = document.getElementById('assistant-view').getBoundingClientRect();
          const form = document.getElementById('assistant-form').getBoundingClientRect();
          const input = document.getElementById('assistant-input').getBoundingClientRect();
          const feed = document.getElementById('assistant-chat');
          return {
            view: { x: view.x, width: view.width },
            form: { y: form.y, bottom: form.bottom, height: form.height },
            input: { width: input.width, height: input.height },
            scrollable: feed.scrollHeight > feed.clientHeight,
            overflow: getComputedStyle(feed).overflowY,
          };
        });
        // Ниже 768px #app сохраняет исторический desktop-min-width 1024px.
        const shellWidth = Math.max(width, 1024);
        assert.ok(chat.view.x >= -0.5 && chat.view.x + chat.view.width <= shellWidth + 0.5,
          `${width}: чат вышел за каркас (${JSON.stringify(chat.view)})`);
        assert.ok(chat.form.bottom <= 900.5 && chat.form.height > 0 && chat.input.width > 0, `${width}: поле ввода чата потеряно`);
        assert.ok(chat.scrollable && ['auto', 'scroll'].includes(chat.overflow), `${width}: лента чата не прокручивается`);

        await openScreen(page, '#harness-btn', '#harness-view');
        const harness = await page.evaluate(() => {
          const view = document.getElementById('harness-view').getBoundingClientRect();
          const feed = document.getElementById('harness-messages');
          return {
            width: view.width,
            header: getComputedStyle(document.getElementById('header')).display,
            tab: getComputedStyle(document.getElementById('tab-bar')).display,
            overflow: getComputedStyle(feed).overflowY,
          };
        });
        assert.ok(harness.width <= Math.max(width, 1024) + 0.5,
          `${width}: ПК-агент вышел за каркас (${harness.width}px)`);
        assert.equal(harness.header, 'none');
        assert.equal(harness.tab, 'none');
        assert.ok(['auto', 'scroll'].includes(harness.overflow));

        await openScreen(page, '#settings-btn', '#settings-view');
        await page.evaluate(() => document.getElementById('settings-stats').click());
        await page.waitForFunction(() => !document.getElementById('stats-view').hidden);
        await page.click('#stats-row-matrix');
        await page.waitForFunction(() => !document.getElementById('matrix-view').hidden);
        const matrix = await page.evaluate(() => {
          const cards = [...document.querySelectorAll('.matrix-card')].map((node) => node.getBoundingClientRect());
          const grid = document.querySelector('.matrix-grid');
          return {
            count: cards.length,
            widths: cards.map((rect) => Math.round(rect.width)),
            heights: cards.map((rect) => Math.round(rect.height)),
            overflow: getComputedStyle(grid).overflowY,
            documentWidth: document.documentElement.scrollWidth,
          };
        });
        assert.equal(matrix.count, 4, `${width}: Матрица потеряла квадранты`);
        assert.ok(Math.abs(matrix.widths[0] - matrix.widths[1]) <= 1, `${width}: сетка Матрицы не 2×2`);
        assert.ok(Math.abs(matrix.widths[2] - matrix.widths[3]) <= 1, `${width}: сетка Матрицы не 2×2`);
        assert.ok(matrix.documentWidth <= Math.max(width, 1024), `${width}: появилось новое горизонтальное переполнение`);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });

  await step('4. Новые светлые поверхности и выбранные состояния читаемы поверх фото', async () => {
    for (const width of [390, 768, 1440]) {
      const { context, page, errors } = await newPage(browser, width);
      try {
        await seedPhoto(page, { version: 2, dim: 0 });
        if (width === 390) await assertOpaqueSurface(page, '#stats-menu-btn');
        await openScreen(page, '#settings-btn', '#settings-view');
        await assertOpaqueSurface(page, '#toast');
        const chevrons = await contrastReport(page, ['.settings-chevron']);
        assert.ok(chevrons[0].ratio >= 4.5, `${width}: шеврон контраст ${chevrons[0].ratio.toFixed(2)}`);

        await openScreen(page, '#qaza-btn', '#qaza-view');
        const qaza = await contrastReport(page, ['.qaza-start-option.is-cursor', '#qaza-done']);
        for (const item of qaza) {
          assert.equal(item.missing, undefined, `${width}: ${item.selector} отсутствует`);
          assert.ok(item.ratio >= 4.5, `${width}: ${item.selector} контраст ${item.ratio.toFixed(2)}`);
        }
        await page.locator('.qaza-add-option').first().click();
        await page.waitForSelector('.qaza-add-option.is-picked');
        const picked = await contrastReport(page, ['.qaza-add-option.is-picked']);
        assert.ok(picked[0].ratio >= 4.5, `${width}: выбор каза контраст ${picked[0].ratio.toFixed(2)}`);

        await switchView(page, 'prayer-settings');
        await page.waitForSelector('.prayer-method-option.is-active');
        const prayer = await contrastReport(page, [
          '.prayer-method-option.is-active', '.prayer-madhhab-option.is-active',
        ]);
        for (const item of prayer) {
          assert.equal(item.missing, undefined, `${width}: ${item.selector} отсутствует`);
          assert.ok(item.ratio >= 4.5, `${width}: ${item.selector} контраст ${item.ratio.toFixed(2)}`);
        }

        await switchView(page, 'matrix');
        await assertOpaqueSurface(page, '.matrix-head');
        const matrix = await contrastReport(page, ['.matrix-title', '.matrix-sync-note']);
        for (const item of matrix) {
          assert.equal(item.missing, undefined, `${width}: ${item.selector} отсутствует`);
          assert.ok(item.ratio >= 4.5, `${width}: ${item.selector} контраст ${item.ratio.toFixed(2)}`);
        }

        await switchView(page, 'assistant');
        if (await page.locator('#assistant-key-modal').isVisible()) await page.click('#assistant-key-cancel');
        await assertOpaqueSurface(page, '.assistant-icon-btn');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });

  await step('5. Reduced motion, forced colors и отключённый backdrop-filter', async () => {
    for (const width of [390, 768, 1440]) {
      const { context, page, errors } = await newPage(browser, width, true, { reducedMotion: 'reduce' });
      try {
        await switchView(page, 'qaza');
        const reduced = await page.evaluate(() => ({
          viewAnimation: getComputedStyle(document.getElementById('qaza-view')).animationName,
          rowTransition: getComputedStyle(document.querySelector('.qaza-row')).transitionDuration,
        }));
        assert.equal(reduced.viewAnimation, 'none', `${width}: анимация экрана не отключена`);
        assert.ok(reduced.rowTransition.split(',').every((value) => Number.parseFloat(value) === 0),
          `${width}: переход строки не отключён`);
        await switchView(page, 'assistant');
        if (await page.locator('#assistant-key-modal').isVisible()) await page.click('#assistant-key-cancel');
        assert.equal(await page.locator('.assistant-msg').first().evaluate((node) => getComputedStyle(node).animationName),
          'none', `${width}: анимация сообщения не отключена`);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }

    for (const width of [390, 1440]) {
      const { context, page, errors } = await newPage(browser, width, false, { forcedColors: 'active' });
      try {
        await seedPhoto(page, { version: 2, dim: 20 });
        await openScreen(page, '#settings-btn', '#settings-view');
        await assertOpaqueSurface(page, '#settings-view');
        const report = await contrastReport(page, [
          '.settings-chevron', '.settings-row.settings-bg-title', '.settings-row.settings-version',
        ]);
        for (const item of report) {
          assert.equal(item.missing, undefined, `${width}: ${item.selector} отсутствует`);
          assert.ok(item.ratio >= 4.5, `${width}: forced-colors ${item.selector} контраст ${item.ratio.toFixed(2)}`);
        }
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }

    for (const width of [390, 1440]) {
      const { context, page, errors } = await newPage(browser, width, true);
      try {
        await switchView(page, 'assistant');
        if (await page.locator('#assistant-key-modal').isVisible()) await page.click('#assistant-key-cancel');
        await page.evaluate(async () => {
          await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
        });
        const selectors = ['#header', '#main', '#assistant-view', '.assistant-icon-btn', '#assistant-form'];
        const before = await page.evaluate((selectors) => selectors.map((selector) => {
          const rect = document.querySelector(selector).getBoundingClientRect();
          return [rect.x, rect.y, rect.width, rect.height];
        }), selectors);
        await page.addStyleTag({ content: '*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}' });
        const after = await page.evaluate((selectors) => selectors.map((selector) => {
          const node = document.querySelector(selector);
          const rect = node.getBoundingClientRect();
          return [rect.x, rect.y, rect.width, rect.height, getComputedStyle(node).backdropFilter];
        }), selectors);
        assert.deepEqual(after.map((item) => item.slice(0, 4)), before,
          `${width}: отключение blur изменило геометрию ${JSON.stringify({ before, after })}`);
        assert.ok(after.every((item) => item[4] === 'none'), `${width}: backdrop-filter не отключён`);
        await assertOpaqueSurface(page, '#header');
        await assertOpaqueSurface(page, '#main');
        await assertOpaqueSurface(page, '.assistant-icon-btn');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });

  await step('6. Hover, focus-visible и active сохраняют контраст и плотную поверхность', async () => {
    for (const width of [390, 1440]) {
      const { context, page, errors } = await newPage(browser, width, true);
      try {
        await openScreen(page, '#settings-btn', '#settings-view');
        await page.hover('#settings-edit-habits');
        const hover = await contrastReport(page, ['#settings-edit-habits']);
        assert.ok(hover[0].ratio >= 4.5, `${width}: hover контраст ${hover[0].ratio.toFixed(2)}`);
        await page.mouse.move(0, 0);

        await switchView(page, 'assistant');
        if (await page.locator('#assistant-key-modal').isVisible()) await page.click('#assistant-key-cancel');
        await page.locator('#assistant-settings').focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        const focus = await page.locator('#assistant-settings').evaluate((node) => {
          const style = getComputedStyle(node);
          return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
        });
        assert.notEqual(focus.style, 'none', `${width}: фокус иконки не виден`);
        assert.ok(focus.width >= 2, `${width}: фокус иконки слишком тонкий`);
        await page.hover('#assistant-settings');
        await page.mouse.down();
        const active = await page.locator('#assistant-settings').evaluate((node) => {
          const style = getComputedStyle(node);
          return { transform: style.transform, background: style.backgroundColor };
        });
        assert.notEqual(active.transform, 'none', `${width}: активное состояние иконки не видно`);
        assert.equal(colorChannels(active.background)[3], 1, `${width}: активная иконка пропускает фото`);
        await page.mouse.move(0, 0);
        await page.mouse.up();

        if (width === 390) {
          await switchView(page, 'main');
          await page.locator('#stats-menu-btn').focus();
          await page.keyboard.press('Tab');
          await page.keyboard.press('Shift+Tab');
          assert.equal(await page.evaluate(() => document.activeElement.id), 'stats-menu-btn',
            'кнопка статистики не получена с клавиатуры');
          const outline = await page.locator('#stats-menu-btn').evaluate((node) => getComputedStyle(node).outlineStyle);
          assert.notEqual(outline, 'none', 'фокус кнопки статистики не виден');
          await page.hover('#stats-menu-btn');
          await page.mouse.down();
          assert.notEqual(await page.locator('#stats-menu-btn').evaluate((node) => getComputedStyle(node).transform),
            'none', 'активное состояние кнопки статистики не видно');
          await page.mouse.move(0, 0);
          await page.mouse.up();
          assert.equal(await page.locator('#stats-menu').isVisible(), false, 'нажатие без отпускания открыло меню');
        }
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });

  await browser.close();
  server.close();
  console.log(`\nИтог: ${passed} PASS, ${failed} FAIL`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => { console.error('FATAL:', error); server.close(); process.exit(1); });
