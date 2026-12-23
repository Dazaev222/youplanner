// Тесты безопасного чтения localStorage при недоступном хранилище
// (аудит 2026-12-16, №83 и №119).
//
// Дефект: localStorage.getItem(...) без try/catch на верхнем уровне модуля
// (js/ui/state.js — ui.mainView) и в функциях чтения (js/data/stats.js —
// readStatsPeriods, js/data/fast.js — hasFastKey). Браузер с запрещённым
// хранилищем (приватный режим/политики) бросает SecurityError на getItem:
// модуль state.js роняет старт приложения целиком, stats/fast — свои экраны.
//
// Контракт: недоступное хранилище читается как «ключа нет» — значения по
// умолчанию ('day', {}, false), без исключения.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

function breakGetItem(sandbox, keys) {
  const real = sandbox.localStorage.getItem;
  sandbox.localStorage.getItem = (key) => {
    if (keys.indexOf(key) !== -1) throw new Error('SecurityError: storage denied');
    return real(key);
  };
}

test('№119: недоступное хранилище при загрузке не роняет app, mainView = day', () => {
  let app;
  assert.doesNotThrow(() => {
    app = loadApp({
      beforeLoad(sandbox) {
        breakGetItem(sandbox, ['youplanner.mainView']);
      },
    });
  }, 'чтение youplanner.mainView на верхнем уровне уронило загрузку');
  assert.equal(app.run('ui.mainView'), 'day', 'режим главного экрана обязан падать на day');
});

test('№119: доступное хранилище по-прежнему возвращает сохранённый mainView', () => {
  const app = loadApp({
    beforeLoad(sandbox) {
      sandbox.localStorage.setItem('youplanner.mainView', 'week');
    },
  });
  assert.equal(app.run('ui.mainView'), 'week', 'предусловие: штатное чтение работает');
});

test('№83: readStatsPeriods при недоступном хранилище возвращает {}, период = month', () => {
  const app = loadApp();
  breakGetItem(app.sandbox, ['youplanner.stats.period']);

  assert.deepEqual(JSON.parse(JSON.stringify(app.context.readStatsPeriods())), {},
    'недоступное хранилище — пустой набор периодов');
  assert.equal(app.context.loadStatsPeriod('hub'), 'month',
    'период по умолчанию — месяц');
});

test('№83: hasFastKey при недоступном хранилище возвращает false, loadFast = null', () => {
  const app = loadApp();
  breakGetItem(app.sandbox, ['youplanner.qaza.fast']);

  assert.equal(app.context.hasFastKey(), false,
    'недоступное хранилище не должно выглядеть как существующий ключ');
  assert.equal(app.context.loadFast(), null, 'счётчик не читается');
});
