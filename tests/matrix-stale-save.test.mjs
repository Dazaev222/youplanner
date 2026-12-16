// Пакет A (аудит 2026-12-16, баги №1 и №5): список задач — снимок экрана,
// а не полная истина. saveTasks удаляет только то, что экран видел раньше
// и убрал сам (options.base); без базы удаления нет, а чужие записи не
// получают надгробий.
//
// Песочница та же, что в tests/planner-sync.test.mjs: живые js/data/*
// в node:vm, localStorage — Map.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const MATRIX_KEY = 'youplanner.matrix.tasks';
const ENVELOPE_KEY = 'youplanner.planner.v1';

function mkTask(id, overrides) {
  return Object.assign({
    id: id,
    title: 'Задача ' + id,
    notes: '',
    due: '2026-11-05',
    doDate: null,
    priority: 2,
    done: false,
    doneAt: null,
    createdAt: '2026-11-04T00:00:00.000Z',
    updatedAt: '2026-11-04T00:00:00.000Z',
    order: 1,
    archived: false,
    schedule: null,
    scheduleUnsupported: false,
    previousOccurrenceId: null,
    generatedAt: null,
  }, overrides || {});
}

function readEnvelope(app) {
  const raw = app.sandbox.localStorage.getItem(ENVELOPE_KEY);
  return raw === null ? null : JSON.parse(raw);
}

function storedIds(app) {
  return Array.from(app.context.loadTasks().map(function (t) { return t.id; }));
}

test('saveTasks без базы не удаляет: чужие записи остаются живы', () => {
  const app = loadApp();
  assert.equal(app.context.saveTasks([mkTask('t1'), mkTask('t2')]), true);
  assert.equal(app.context.saveTasks([mkTask('t1')]), true);

  const env = readEnvelope(app);
  assert.ok(env.snapshot.entries.t2, 'запись t2 удалена без базы');
  assert.equal(env.snapshot.tombstones.t2, undefined, 't2 получила надгробие без базы');
  assert.equal(env.snapshot.tombstones.t1, undefined);
});

test('saveTasks с базой удаляет только явно убранное', () => {
  const app = loadApp();
  assert.equal(app.context.saveTasks([mkTask('t1'), mkTask('t2')]), true);
  assert.equal(app.context.saveTasks([mkTask('t2')], {
    base: [mkTask('t1'), mkTask('t2')],
  }), true);

  const env = readEnvelope(app);
  assert.equal(env.snapshot.entries.t1, undefined, 'убранная t1 осталась живой');
  assert.ok(env.snapshot.tombstones.t1, 'tombstone t1 не записан');
  assert.ok(env.snapshot.entries.t2, 't2 удалена, хотя осталась в списке');
  assert.equal(env.snapshot.tombstones.t2, undefined, 't2 получила надгробие');
});

test('пустая база ничего не удаляет', () => {
  const app = loadApp();
  assert.equal(app.context.saveTasks([mkTask('t1')]), true);
  assert.equal(app.context.saveTasks([], { base: [] }), true);

  const env = readEnvelope(app);
  assert.ok(env.snapshot.entries.t1, 'пустая база удалила запись');
  assert.equal(env.snapshot.tombstones.t1, undefined);
});

test('база принимает объекты и строки id', () => {
  const app = loadApp();
  assert.equal(app.context.saveTasks([mkTask('t1'), mkTask('t2'), mkTask('t3')]), true);
  assert.equal(app.context.saveTasks([mkTask('t3')], {
    base: ['t1', mkTask('t2'), { id: 't3' }],
  }), true);

  const env = readEnvelope(app);
  assert.equal(env.snapshot.entries.t1, undefined, 't1 не удалена по строковому id');
  assert.equal(env.snapshot.entries.t2, undefined, 't2 не удалена по объекту');
  assert.ok(env.snapshot.entries.t3, 't3 осталась в списке, но удалена');
  assert.ok(env.snapshot.tombstones.t1 && env.snapshot.tombstones.t2);
  assert.equal(env.snapshot.tombstones.t3, undefined);
});

test('мусор в базе не роняет запись', () => {
  const app = loadApp();
  assert.equal(app.context.saveTasks([mkTask('t1')]), true);
  assert.equal(app.context.saveTasks([mkTask('t1', { title: 'Правка' })], {
    base: [null, undefined, 7, {}, { id: '' }, { id: null }, 't1'],
  }), true);

  const env = readEnvelope(app);
  assert.ok(env.snapshot.entries.t1);
  assert.equal(env.snapshot.entries.t1.fields.title.value, 'Правка');
  assert.equal(env.snapshot.tombstones.t1, undefined);
});
