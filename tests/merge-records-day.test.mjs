// mergeRecordsByDay сравнивал значения полей дня через JSON.stringify
// (аудит 2026-12-13): сериализация двух объектов на каждое поле каждого
// общего дня при каждой сверке с облаком. Запись дня — это { value, level },
// поэтому сравнение идёт по этим двум ключам, без JSON.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const DAY = '2026-12-13';

function merge(app, local, cloud) {
  app.sandbox.__local = local;
  app.sandbox.__cloud = cloud;
  return app.run('mergeRecordsByDay(globalThis.__local, globalThis.__cloud, true)');
}

test('слияние дня не сериализует значения через JSON.stringify', () => {
  const app = loadApp();
  app.run('globalThis.__jsonCalls = 0; globalThis.__jsonStringify = JSON.stringify;' +
    ' JSON.stringify = function () { globalThis.__jsonCalls++;' +
    ' return globalThis.__jsonStringify.apply(JSON, arguments); };');

  const merged = merge(app,
    { [DAY]: { h1: { value: 1, level: null } } },
    { [DAY]: { h1: { value: 1, level: null }, h2: { value: 2, level: null } } });

  assert.equal(app.context.__jsonCalls, 0,
    'сравнение записей дня снова проходит через JSON.stringify');
  assert.equal(merged[DAY].h2.value, 2, 'поле, которого не было локально, приходит с сервера');
});

test('равные по значению записи не подменяются объектами из облака', () => {
  const app = loadApp();
  const localEntry = { value: 1, level: null };
  const cloudEntry = { level: null, value: 1 };   // тот же смысл, другой порядок ключей

  const merged = merge(app, { [DAY]: { h1: localEntry } }, { [DAY]: { h1: cloudEntry } });

  assert.equal(merged[DAY].h1, localEntry,
    'запись с равными value/level не должна заменяться');
});

test('разошедшиеся записи уходят серверной стороне при cloudWins', () => {
  const app = loadApp();

  const merged = merge(app,
    { [DAY]: { h1: { value: 1, level: null } } },
    { [DAY]: { h1: { value: 5, level: 'late' } } });

  assert.equal(merged[DAY].h1.value, 5, 'облачное значение должно победить');
  assert.equal(merged[DAY].h1.level, 'late', 'уровень записи тоже переносится');
});

test('скалярные записи старой схемы сравниваются по значению', () => {
  const app = loadApp();

  const merged = merge(app,
    { [DAY]: { h2: true } },
    { [DAY]: { h2: true, h3: false } });

  assert.equal(merged[DAY].h2, true);
  assert.equal(merged[DAY].h3, false, 'новое скалярное поле приходит с сервера');
});
