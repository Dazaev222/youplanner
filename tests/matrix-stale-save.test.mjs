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
  assert.deepEqual(storedIds(app), ['t1', 't2'], 't2 пропала из списка хранилища');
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
  assert.deepEqual(storedIds(app), ['t2']);
});

test('устаревший экран не стирает чужую задачу', () => {
  const app = loadApp();

  // Экран A: его список задач — [t1] (создана через действие экрана).
  const t1 = app.context.addTask('q1', { title: 'Задача t1' });
  assert.ok(t1, 'экран A не создал t1');

  // Пока экран A не перерисовывался, другое устройство B добавило t2.
  assert.equal(app.context.saveTasks([t1, mkTask('t2')]), true);

  // A отмечает свою t1 выполненной на устаревшем списке [t1].
  assert.equal(app.context.toggleDone(t1.id), true);

  const env = readEnvelope(app);
  assert.ok(env.snapshot.entries.t2, 'устаревший экран удалил чужую t2');
  assert.equal(env.snapshot.tombstones.t2, undefined, 'чужая t2 получила надгробие');
  assert.ok(env.snapshot.entries[t1.id], 't1 пропала из envelope');
  assert.equal(env.snapshot.entries[t1.id].fields.completion.value.done, true,
    'правка t1 не доехала до envelope');
  assert.deepEqual(storedIds(app).sort(), [t1.id, 't2'].sort(), 'список хранилища потерял запись');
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
  assert.deepEqual(storedIds(app), ['t1']);
});

test('loadTasks: битый JSON → null, не-массивный JSON → null', () => {
  const app = loadApp();

  app.sandbox.localStorage.setItem(MATRIX_KEY, '{это не json');
  assert.equal(app.context.loadTasks(), null, 'битый JSON притворился пустым списком');

  app.sandbox.localStorage.setItem(MATRIX_KEY, JSON.stringify({ tasks: [] }));
  assert.equal(app.context.loadTasks(), null, 'не-массивный JSON притворился пустым списком');
});

test('A2: stored === null → saveTasks не пишет и возвращает false', () => {
  const app = loadApp();
  app.sandbox.localStorage.setItem(MATRIX_KEY, '{битый json');
  const brokenBefore = app.sandbox.localStorage.getItem(MATRIX_KEY);

  assert.equal(app.context.saveTasks([mkTask('t1')]), false,
    'запись поверх битого JSON притворилась успехом');
  assert.equal(app.sandbox.localStorage.getItem(MATRIX_KEY), brokenBefore,
    'битый JSON в хранилище затёрт');
  assert.equal(app.sandbox.localStorage.getItem(ENVELOPE_KEY), null,
    'envelope создан при отказе записи');
});
