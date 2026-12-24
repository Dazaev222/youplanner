// №100: офлайн-старт больше не сеет DEFAULT_HABITS. Пустая таблица до связи —
// честнее выдуманного списка; дефолты остаются только когда сервер ответил
// и подтвердил, что он пуст (reachable + serverEmpty).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const HABITS_KEY = 'youplanner.habits';

test('офлайн-сверка при пустом хранилище не сеет дефолтные привычки', () => {
  const app = loadApp();

  // Ключа нет вовсе — первый запуск без сети. В харнес-лоадере приложение
  // стартует само и уже могло что-то записать, поэтому проверяем действие,
  // а не состояние до вызова.
  app.context.settleHabitsAfterSync({ reachable: false });

  const stored = app.sandbox.localStorage.getItem(HABITS_KEY);
  assert.equal(stored, null,
    'офлайн-блок больше не должен писать дефолты в хранилище');
});

test('reachable + serverEmpty при пустом хранилище по-прежнему сеет дефолты', () => {
  const app = loadApp();

  app.context.settleHabitsAfterSync({ reachable: true, serverEmpty: true });

  const habits = app.context.loadHabits();
  assert.ok(habits.length > 0, 'ветка serverEmpty должна остаться рабочей');
  assert.ok(habits.every((h) => typeof h.id === 'string' && h.id !== ''
    && typeof h.name === 'string'), 'дефолты валидны для рендера');
});

test('офлайн-сверка не сеет дефолты поверх чужого списка', () => {
  const app = loadApp();
  // «Пресс» уже в списке — миграция дополнять нечего, список неизменен.
  const existing = [
    { id: 'my-habit', name: 'Своя привычка', type: 'boolean', unit: '', goal: null },
    { id: 'h12', name: 'Пресс', type: 'choice', unit: '', goal: null, time: null },
  ];
  app.sandbox.localStorage.setItem(HABITS_KEY, JSON.stringify(existing));

  app.context.settleHabitsAfterSync({ reachable: false });

  assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem(HABITS_KEY)), existing,
    'локальный список офлайн-сверка не меняет');
});