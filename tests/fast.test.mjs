// Юнит-тесты статистики уразы (js/data/fast.js).
//
// fastPeriodStats — чистая арифметика периода: значения done-событий по дням,
// суммы «Возмещено» и «Добавлено» и начало истории. Функция не пишет и не
// читает хранилище, поэтому история собирается руками: какие события в каком
// дне лежат, решает тест. Источники — строками 'done'/'add'/'set': это
// значения FAST_SOURCE_* из модуля, а сами константы в песочнице живут
// в глобальной лексической области и на context их не вынести

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const fastCases = [
  {
    name: 'fastPeriodStats: done-события попадают в свой день, add и set — не в значения',
    run: (context) => {
      const fast = {
        version: 1,
        remaining: 3,
        // История лежит, как пишется: даты не обязаны идти по возрастанию
        history: [
          { date: '2026-01-02', count: 5, source: 'add' },
          { date: '2026-01-01', count: 1, source: 'done' },
          { date: '2026-01-03', count: 1, source: 'done' },
          { date: '2026-01-02', count: 1, source: 'done' },
          { date: '2026-01-03', count: 7, source: 'set' },
        ],
      };
      const dates = ['2026-01-01', '2026-01-02', '2026-01-03'];
      const result = context.fastPeriodStats(fast, dates);

      // done-события дня складываются в значение дня; add растит остаток
      // и идёт только в added, set — перезапись счётчика, графику чужая
      assert.deepEqual(Array.from(result.values), [1, 1, 1]);
      assert.equal(result.done, 3);
      assert.equal(result.added, 5);
    },
  },
  {
    name: 'fastPeriodStats: since — минимум по всей истории, не по периоду',
    run: (context) => {
      const fast = {
        version: 1,
        remaining: 2,
        history: [
          // Самая ранняя дата лежит вне периода и после неё в истории
          // есть более свежие: начало всё равно она
          { date: '2026-02-10', count: 1, source: 'done' },
          { date: '2025-12-31', count: 10, source: 'set' },
          { date: '2026-01-01', count: 1, source: 'done' },
          { date: '2025-11-15', count: 4, source: 'add' },
        ],
      };
      const dates = ['2026-01-01', '2026-01-02'];
      const result = context.fastPeriodStats(fast, dates);

      // «История копится с» не меняется от выбранного окна
      assert.equal(result.since, '2025-11-15');

      // События вне периода ни в значения, ни в суммы не попадают
      assert.deepEqual(Array.from(result.values), [1, 0]);
      assert.equal(result.done, 1);
      assert.equal(result.added, 0);
    },
  },
  {
    name: 'fastPeriodStats: пустая история — нули и since null',
    run: (context) => {
      const dates = ['2026-01-01', '2026-01-02'];
      const result = context.fastPeriodStats({ version: 1, remaining: 0, history: [] }, dates);

      assert.deepEqual(Array.from(result.values), [0, 0]);
      assert.equal(result.done, 0);
      assert.equal(result.added, 0);
      assert.equal(result.since, null);
    },
  },
  {
    name: 'fastPeriodStats: счётчика и истории нет вовсе — нули, период не падает',
    run: (context) => {
      const dates = ['2026-01-01', '2026-01-02', '2026-01-03'];

      // Счётчик не заведён — readFast() вернул бы null, функция получает null
      const noFast = context.fastPeriodStats(null, dates);
      assert.deepEqual(Array.from(noFast.values), [0, 0, 0]);
      assert.equal(noFast.done, 0);
      assert.equal(noFast.added, 0);
      assert.equal(noFast.since, null);

      // История не массив — читать нечего, но длины периода держат форму
      const badHistory = context.fastPeriodStats({ history: 'не массив' }, dates);
      assert.deepEqual(Array.from(badHistory.values), [0, 0, 0]);
      assert.equal(badHistory.since, null);

      // dates не массив — значений нет вовсе
      const noDates = context.fastPeriodStats(
        { history: [{ date: '2026-01-01', count: 1, source: 'done' }] },
        null,
      );
      assert.deepEqual(Array.from(noDates.values), []);
      assert.equal(noDates.done, 0);
      assert.equal(noDates.added, 0);
      assert.equal(noDates.since, null);
    },
  },
];

for (const scenario of fastCases) {
  test(scenario.name, () => {
    const { context } = loadApp();
    scenario.run(context);
  });
}

/* --- «ключа нет» и «ключ битый» обязаны различаться ----------------------- */

/* loadFast() возвращает null в обоих случаях, и прежний экран показывал
   стартовую форму молча. «Сохранить» в ней зовёт setFast(fast ||
   {remaining: 0, history: []}) — то есть неразбираемый, но существующий
   счётчик с историей отмеченных дней стирался без единого слова.
   Отказывать нельзя: чинить раздел иначе нечем, поэтому предупреждение
   ложится в уже существующий note формы. */

function fastDom(context, values) {
  const nodes = new Map();
  for (const id of ['fast-init', 'fast-main', 'fast-init-cancel', 'fast-init-note',
    'fast-remaining', 'fast-done']) {
    nodes.set(id, { id, hidden: true, textContent: '', disabled: false });
  }
  context.document.getElementById = (id) => nodes.get(id) || null;
  context.document.querySelector = () => null;
  for (const [key, value] of Object.entries(values || {})) {
    if (value === undefined) context.localStorage.removeItem(key);
    else context.localStorage.setItem(key, value);
  }
  return nodes;
}

test('hasFastKey: различает отсутствие ключа и битый JSON', () => {
  const { context } = loadApp();
  context.localStorage.removeItem('youplanner.qaza.fast');
  assert.equal(context.hasFastKey(), false, 'без ключа — первого запуска нет');
  context.localStorage.setItem('youplanner.qaza.fast', '{"remaining":2,"hist');
  assert.equal(context.hasFastKey(), true, 'битый ключ — он существует');
  assert.equal(context.loadFast(), null, 'и при этом не читается');
});

test('start-форма при битом ключе предупреждает о потере истории', () => {
  const { context } = loadApp();
  const nodes = fastDom(context, {
    'youplanner.qaza.fast': '{"remaining":4,"history":[{"date":"2026-11-01"',
  });
  context.renderFastView();
  const note = nodes.get('fast-init-note').textContent;
  assert.match(note, /не читаются/, 'экран обязан сказать, что данные битые');
  assert.match(note, /потеря/, 'и что сохранение уничтожит историю');
});

test('первый запуск (ключа нет) — без пугающего предупреждения', () => {
  const { context } = loadApp();
  const nodes = fastDom(context, {});
  context.renderFastView();
  assert.equal(nodes.get('fast-init-note').textContent, '',
    'чистое хранилище не «повреждённые данные», а первый запуск');
});

// №118: двойной тап «Возместить 1 день» возмещал два дня подряд — второй
// тап срабатывал до перерисовки. Блокировка до результата, после отказа
// кнопка оживает сразу.

test('№118: двойной тап «Возместить 1 день» возмещает только один день', async () => {
  const { context } = loadApp();
  const nodes = fastDom(context, {
    'youplanner.qaza.fast': JSON.stringify({ version: 1, remaining: 3, history: [] }),
  });
  context.renderFastView();

  context.onFastDone();   // первый тап
  context.onFastDone();   // второй тап под блокировкой
  assert.equal(context.loadFast().remaining, 2,
    'двойной тап возместил два дня');

  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(nodes.get('fast-done').disabled, false,
    'кнопка не ожила после снятия блокировки');
  context.onFastDone();
  assert.equal(context.loadFast().remaining, 1,
    'после снятия блокировки возмещение должно работать снова');
});

test('№118: отказ записи не запечатывает «Возместить 1 день»', () => {
  const { context } = loadApp();
  const nodes = fastDom(context, {
    'youplanner.qaza.fast': JSON.stringify({ version: 1, remaining: 3, history: [] }),
  });
  context.renderFastView();

  const realSet = context.localStorage.setItem.bind(context.localStorage);
  context.localStorage.setItem = () => {
    const error = new Error('QuotaExceededError');
    error.name = 'QuotaExceededError';
    throw error;
  };
  context.onFastDone();
  assert.equal(nodes.get('fast-done').disabled, false,
    'после отказа кнопка обязана быть активной');
  assert.equal(context.loadFast().remaining, 3, 'отказ не должен менять остаток');

  context.localStorage.setItem = realSet;
  context.onFastDone();
  assert.equal(context.loadFast().remaining, 2, 'возмещение после отказа не сработало');
});