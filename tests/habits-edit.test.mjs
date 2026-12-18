// Тесты общей логики строк списка привычек (js/ui/habits-edit.js, этап D.5).
//
// Модалка и экран «Привычки» раньше держали по дословной копии сборки patch
// (и подтверждения удаления); теперь patch собирает одна функция
// buildHabitPatch. Контракт: имя триммится; время попадает в patch только
// у привычек с уровнями (Коран — h8, см. QURAN_HABIT_ID); тип — только пока
// по привычке нет записей.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

test('buildHabitPatch: имя триммится, время у обычной привычки не ставится', () => {
  const app = loadApp();
  const patch = app.context.buildHabitPatch('h-custom', {
    name: '  Пресс  ', type: 'number', unit: 'раз', goal: 10, time: null,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(patch)), {
    name: 'Пресс', unit: 'раз', goal: 10, type: 'number',
  }, 'лишних ключей (time) у привычки без уровней быть не должно');
});

test('buildHabitPatch: уровневой привычке время ставится, тип НЕ ставится', () => {
  const app = loadApp();
  const patch = app.context.buildHabitPatch('h8', {
    name: 'Коран', type: 'choice', unit: '', goal: null, time: '07:30',
  });
  const plain = JSON.parse(JSON.stringify(patch));
  assert.equal(plain.time, '07:30', 'время должно попасть в patch у уровневой привычки');
  // Прежняя проверка утверждала обратное («пока записей нет, тип можно
  // менять») — то есть закрепляла расхождение. Тип Корана, Спорта и Пресса
  // задан id: таблица (main-table:814), карточки дня, прогресс и попап уровня
  // ветвятся по id, а choice для h8 отдал бы ему чужой CHOICE_OPTIONS вместо
  // счёта страниц. Менять его нельзя ни при каких данных.
  assert.equal('type' in plain, false,
    'тип уровневой привычки не выезжает в patch даже без записей');
});

test('buildHabitPatch: тип заблокирован у всех привычек с уровнями', () => {
  const app = loadApp();
  for (const id of ['h8', 'h7', 'h12']) {
    const patch = JSON.parse(JSON.stringify(
      app.context.buildHabitPatch(id, {
        name: 'X', type: 'number', unit: '', goal: 5, time: null,
      })));
    assert.equal('type' in patch, false, id + ': тип задан id, правка не ушла');
  }
});
/* --- №109: единый лимит длины названия привычки ------------------------------ */

test('№109: название длиннее лимита отклоняется с сообщением о превышении', () => {
  const app = loadApp();
  const long = 'а'.repeat(app.run('HABIT_NAME_MAX') + 1);

  const result = app.context.validateHabitForm({ name: long, type: 'boolean' });
  assert.equal(result.ok, false, 'слишком длинное название должно отклоняться');
  assert.match(result.error, /не больше \d+ символов/,
    'сообщение называет лимит: ' + result.error);

  // граница: ровно лимит — проходит (пустое хранилище, дубликата нет)
  const exact = app.context.validateHabitForm({
    name: 'а'.repeat(app.run('HABIT_NAME_MAX')), type: 'boolean',
  });
  assert.equal(exact.ok, true, 'название ровно по лимиту должно приниматься');
});

test('№109: поля названия несут maxlength с тем же лимитом', () => {
  const app = loadApp();
  const nodes = {};
  app.sandbox.document.getElementById = (id) =>
    nodes[id] || (nodes[id] = {
      id, innerHTML: '', hidden: false, textContent: '',
      querySelector() { return null; },
      querySelectorAll() { return []; },
    });
  app.run('appState.habits = loadHabits();');
  app.sandbox.localStorage.setItem('youplanner.habits',
    JSON.stringify([{ id: 'hx', name: 'Тест', type: 'boolean', goal: null }]));
  app.run('appState.habits = loadHabits();');

  app.context.renderHabitList();
  const re = new RegExp('maxlength="' + app.run('HABIT_NAME_MAX') + '"');
  assert.ok(re.test(nodes['habit-list'].innerHTML),
    'поле названия модалки обязано нести maxlength');

  app.context.renderHabitsEditList();
  assert.ok(re.test(nodes['habits-edit-list'].innerHTML),
    'поле названия экрана «Привычки» обязано нести maxlength');
});