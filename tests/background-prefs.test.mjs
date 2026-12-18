import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const PREFS_KEY = 'youplanner.app_bg';

function storedPrefs(app) {
  const raw = app.sandbox.localStorage.getItem(PREFS_KEY);
  return raw ? JSON.parse(raw) : null;
}

test('новая установка использует декоративное затемнение 20%', () => {
  const app = loadApp();
  assert.equal(app.run('BG_DIM_DEFAULT'), 20);
  assert.equal(app.context.loadBgDim(), 20);
});

test('старая настройка без версии один раз переходит на 20% и сохраняет фото', () => {
  const app = loadApp();
  app.sandbox.localStorage.setItem(PREFS_KEY, JSON.stringify({ dim: 80 }));
  const writes = [];
  const setItem = app.sandbox.localStorage.setItem;
  app.sandbox.localStorage.setItem = (key, value) => {
    if (key === PREFS_KEY) writes.push(value);
    return setItem(key, value);
  };

  assert.equal(app.context.loadBgDim(), 20);
  assert.deepEqual(storedPrefs(app), { version: 2, dim: 20 });
  assert.equal(writes.length, 1, 'миграция должна записать настройку ровно один раз');

  assert.equal(app.context.loadBgDim(), 20);
  assert.equal(writes.length, 1, 'повторное чтение не должно мигрировать настройку заново');
});

test('версия 2 сохраняет пользовательское значение между чтениями', () => {
  const app = loadApp();
  app.sandbox.localStorage.setItem(PREFS_KEY, JSON.stringify({ version: 2, dim: 73.4 }));
  assert.equal(app.context.loadBgDim(), 73);
  assert.equal(app.context.loadBgDim(), 73);
  assert.deepEqual(storedPrefs(app), { version: 2, dim: 73.4 });
});

test('битая, неизвестная и нечисловая настройка получают безопасный default', () => {
  for (const raw of [
    '{broken',
    JSON.stringify({ version: 99, dim: 80 }),
    JSON.stringify({ version: 2, dim: '80' }),
    JSON.stringify({ version: 2, dim: null }),
    JSON.stringify({ version: 2 }),
  ]) {
    const app = loadApp();
    app.sandbox.localStorage.setItem(PREFS_KEY, raw);
    assert.equal(app.context.loadBgDim(), 20, raw);
    assert.equal(app.sandbox.localStorage.getItem(PREFS_KEY), raw,
      'неизвестное или повреждённое значение не должно затираться при чтении');
  }
});

test('значения версии 2 ограничиваются диапазоном 0–100', () => {
  const app = loadApp();
  for (const [input, expected] of [[-40, 0], [140, 100], [12.6, 13]]) {
    app.sandbox.localStorage.setItem(PREFS_KEY, JSON.stringify({ version: 2, dim: input }));
    assert.equal(app.context.loadBgDim(), expected);
  }
});

test('saveBgDim валидирует вход, ограничивает его и пишет версию 2', () => {
  const app = loadApp();
  assert.equal(app.context.saveBgDim(-1), true);
  assert.deepEqual(storedPrefs(app), { version: 2, dim: 0 });
  assert.equal(app.context.saveBgDim(101), true);
  assert.deepEqual(storedPrefs(app), { version: 2, dim: 100 });
  assert.equal(app.context.saveBgDim(42.7), true);
  assert.deepEqual(storedPrefs(app), { version: 2, dim: 43 });
  assert.equal(app.context.saveBgDim('42'), true);
  assert.deepEqual(storedPrefs(app), { version: 2, dim: 20 });
  assert.equal(app.context.saveBgDim(Infinity), true);
  assert.deepEqual(storedPrefs(app), { version: 2, dim: 20 });
});

test('недоступный localStorage не роняет приложение и не создаёт цикл миграции', () => {
  const app = loadApp();
  app.sandbox.localStorage.setItem(PREFS_KEY, JSON.stringify({ dim: 80 }));
  let writes = 0;
  app.sandbox.localStorage.getItem = () => { throw new Error('Storage denied'); };
  app.sandbox.localStorage.setItem = () => { writes++; throw new Error('Storage denied'); };

  assert.equal(app.context.loadBgDim(), 20);
  assert.equal(app.context.loadBgDim(), 20);
  assert.equal(writes, 0, 'после отказа чтения не должна предприниматься запись');
  assert.equal(app.context.saveBgDim(35), false);
  assert.equal(writes, 1);
});

test('сжатие фона сохраняет контракт {blob,dim}, default 20 и закрывает bitmap', async () => {
  const app = loadApp();
  let closed = 0;
  const bitmap = { width: 100, height: 50, close() { closed++; } };
  app.sandbox.createImageBitmap = async () => bitmap;
  app.sandbox.document.createElement = () => ({
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage() {},
        getImageData() {
          return { data: new Uint8ClampedArray(16 * 16 * 4).fill(255) };
        },
      };
    },
    toBlob(resolve) { resolve(new Blob(['image'], { type: 'image/webp' })); },
  });

  const packed = await app.context.compressBgImage(new Blob(['source'], { type: 'image/png' }));
  assert.equal(packed.dim, 20, 'загрузка нового фото не должна подбирать затемнение по яркости');
  assert.ok(packed.blob instanceof Blob);
  assert.equal(closed, 1, 'bitmap должен закрываться после сжатия');
});
