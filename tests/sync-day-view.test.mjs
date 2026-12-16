// Режим «День»: у карточек нет кругов прогресса, но syncMainViewFromData
// раньше всё равно пытался их патчить — искал строку в #habits-tbody, падал,
// и гвард откатывал экран к полному renderMainView (потеря фокуса/ввода).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const HABITS = [
  { id: 'h1', name: 'Фаджр', type: 'boolean', unit: '', goal: null },
  { id: 'h2', name: 'Вода', type: 'number', unit: 'ст.', goal: 8 },
];

test('режим «День»: sync:applied на неизменившихся данных не уходит в полный рендер', () => {
  const app = loadApp();
  const { sandbox, run } = app;
  sandbox.window.matchMedia = () => ({ matches: true });
  const errors = [];
  sandbox.console = {
    error: (...args) => errors.push(args.map(String).join(' ')),
    warn() {},
    log() {},
  };

  run(`
    appState.weekStart = getWeekStart(new Date());
    localStorage.setItem('youplanner.habits', JSON.stringify(${JSON.stringify(HABITS)}));
    appState.habits = loadHabits();
    ui.mainView = 'day';
    refreshMainSnapshot();
    globalThis.__renderMainViewCalls = 0;
    const __orig = renderMainView;
    renderMainView = function () {
      globalThis.__renderMainViewCalls++;
      return __orig.apply(this, arguments);
    };
  `);

  run("bus.emit('sync:applied')");

  assert.equal(run('globalThis.__renderMainViewCalls'), 0,
    'полный рендер главного экрана в режиме «День»');
  assert.equal(errors.length, 0, 'точечный путь упал: ' + errors.join('; '));
});
