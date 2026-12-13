// Откат неудачной записи не должен подменять день целиком (аудит 2026-12-13).
// setRecord копировал день через JSON.parse(JSON.stringify(day)) на каждой
// записи одного поля — лишние аллокации на слабом устройстве. При этом
// инвариант проекта (js/data/records.js): кэш откатывается in-place, иначе
// ссылки, взятые до записи, расходятся с содержимым кэша.
//
// Тест фиксирует наблюдаемое следствие: после неудачной записи день — тот же
// объект, неизменённые поля сохраняют ссылки, изменённое поле вернулось.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const RECORDS_KEY = 'youplanner.records';
const DAY = '2026-12-13';

function failRecordsWrites(app) {
  const base = app.sandbox.localStorage;
  app.sandbox.localStorage = {
    getItem: (key) => base.getItem(key),
    setItem: (key, value) => {
      if (key === RECORDS_KEY) throw new Error('QuotaExceededError');
      base.setItem(key, value);
    },
    removeItem: (key) => base.removeItem(key),
    clear: () => base.clear(),
    get length() { return base.length; },
    key: (i) => base.key(i),
  };
}

test('неудачная запись откатывает только изменённое поле, не заменяя день', () => {
  const app = loadApp();
  app.run('saveRecords({"' + DAY + '": {' +
    '"h1": {"value": 1, "level": null}, ' +
    '"h2": {"value": 2, "level": null}}})');

  const dayBefore = app.run('loadRecords()["' + DAY + '"]');
  const h1Before = dayBefore.h1;
  const h2Before = dayBefore.h2;

  failRecordsWrites(app);
  const ok = app.run('setRecord("' + DAY + '", "h1", 5)');

  assert.equal(ok, false, 'запись должна сообщить о провале');
  const dayAfter = app.run('loadRecords()["' + DAY + '"]');
  assert.equal(dayAfter, dayBefore, 'день в кэше подменён копией');
  assert.equal(dayAfter.h2, h2Before, 'неизменённое поле потеряло ссылку');
  assert.equal(dayAfter.h1, h1Before, 'изменённое поле не откатилось');
});

test('неудачная запись в новый день не создаёт ключ даты', () => {
  const app = loadApp();
  app.run('saveRecords({})');

  failRecordsWrites(app);
  const ok = app.run('setRecord("2026-12-14", "h1", 1)');

  assert.equal(ok, false);
  assert.equal(app.run('Object.prototype.hasOwnProperty.call(loadRecords(), "2026-12-14")'), false,
    'день, которого не было, не должен появиться после отката');
});

test('неудачное удаление возвращает прежнее значение поля', () => {
  const app = loadApp();
  app.run('saveRecords({"' + DAY + '": {"h1": {"value": 1, "level": null}}})');

  failRecordsWrites(app);
  const ok = app.run('setRecord("' + DAY + '", "h1", null)');

  assert.equal(ok, false);
  assert.equal(app.run('getRecord("' + DAY + '", "h1").value'), 1,
    'удалённое поле должно вернуться при провале записи');
});
