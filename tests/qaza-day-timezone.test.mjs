// №20/21: граница дня каза по текущему часовому поясу устройства и счётчик
// h6 по журналу дня.
//
// №20: kazaDayFor смешивал минуты UTC+3 (prayerMinutes/prayerTimes) с
// локальной датой устройства (toISODate): вне UTC+3 день каза сдвигался и
// ночью «прыгал» между днями. Теперь и граница Фаджра, и ключ дня — в
// локальной зоне устройства.
// №21: h6 присваивался по локальной истории (qaza.history), а не по журналу
// выполнений (youplanner.qaza.log): если история устройства отстала от
// журнала (второе устройство, неотправленная правка раздела), новая отметка
// затирала чужой счётчик дня. Теперь h6 равен числу неручных записей
// журнала за день каза.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const QAZA_KEY = 'youplanner.qaza';
const QAZA_LOG_KEY = 'youplanner.qaza.log';

// Временно переключает часовой пояс процесса (Node читает TZ и в песочнице vm)
function withTimeZone(tz, fn) {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

// Локальные «часы» для момента в поясе процесса: Date(year, month-1, day, h, m)
function localDate(year, month, day, hour, minute) {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

// Подменяет new Date() в песочнице на фиксированный локальный момент
function freezeNow(app, year, month, day, hour, minute) {
  app.run('(function () {' +
    '  const RealDate = Date;' +
    '  const fixed = new RealDate(' + year + ',' + (month - 1) + ',' + day + ',' +
        hour + ',' + minute + ',0,0).getTime();' +
    '  class FixedDate extends RealDate {' +
    '    constructor(...args) {' +
    '      if (args.length === 0) super(fixed); else super(...args);' +
    '    }' +
    '    static now() { return fixed; }' +
    '  }' +
    '  globalThis.Date = FixedDate;' +
    '})();');
}

test('№20: UTC+5, 01:00 до Фаджра — ещё вчерашний день каза, а не сегодняшний', () => {
  withTimeZone('Asia/Yekaterinburg', () => {
    const app = loadApp();
    const now = localDate(2026, 12, 26, 1, 0);
    assert.equal(app.context.kazaDayFor(now), '2026-12-25',
      'в 01:00 пояса UTC+5 (23:00 UTC+3) день каза обязан быть вчерашним');
    // После локального Фаджра (fallback 05:00 UTC+3 = 07:00 UTC+5) — сегодня
    assert.equal(app.context.kazaDayFor(localDate(2026, 12, 26, 8, 0)), '2026-12-26');
    // В полночь по локальному времени день не «прыгает» на сегодня до Фаджра
    assert.equal(app.context.kazaDayFor(localDate(2026, 12, 26, 0, 30)), '2026-12-25');
  });
});

test('№20: UTC+5 — граница Фаджра по координатам пересчитана в локальную зону', () => {
  withTimeZone('Asia/Yekaterinburg', () => {
    const app = loadApp();
    const lat = 43.3169;
    const lng = 45.6981;
    app.sandbox.localStorage.setItem('youplanner.prayer', JSON.stringify({
      lat: lat, lng: lng, madhhab: 'shafi', method: 'dum-chr',
    }));
    const fajrUtc3 = app.context.prayerTimes('2026-12-26', lat, lng, 'shafi', 'dum-chr').fajr;
    assert.ok(Number.isFinite(fajrUtc3), 'расчёт Фаджра для координат не удался');
    // UTC+5 опережает UTC+3 на 2 часа: локальная граница = Фаджр + 120 минут
    const expectedLocal = (fajrUtc3 + 120) % 1440;
    const boundary = app.context.kazaDayBoundary(localDate(2026, 12, 26, 12, 0));
    // Допуск — доли секунды: граница считается через момент эпохи (мс)
    assert.ok(Math.abs(boundary - expectedLocal) < 1e-3,
      'kazaDayBoundary вернул ' + boundary + ', ожидалось локальное ' + expectedLocal);

    // Физический момент Фаджра в UTC: полночь UTC+3 + минуты Фаджра
    const boundaryMs = Date.UTC(2026, 11, 26) - 3 * 3600000 + fajrUtc3 * 60000;
    assert.equal(app.context.kazaDayFor(new Date(boundaryMs - 60000)), '2026-12-25',
      'за минуту до локального Фаджра день ещё вчерашний');
    assert.equal(app.context.kazaDayFor(new Date(boundaryMs + 60000)), '2026-12-26',
      'через минуту после локального Фаджра день уже сегодняшний');
  });
});

test('№20: UTC+5 — без координат fallback 05:00 UTC+3 пересчитан в 07:00 локального', () => {
  withTimeZone('Asia/Yekaterinburg', () => {
    const app = loadApp();
    const now = localDate(2026, 12, 26, 12, 0);
    assert.equal(app.context.kazaDayBoundary(now), 7 * 60,
      'fallback-граница обязана быть в минутах локальной зоны (07:00 UTC+5)');
  });
});

test('№20: история в loadQaza обрезается по локальному дню каза', () => {
  withTimeZone('Asia/Yekaterinburg', () => {
    const app = loadApp();
    const storage = app.sandbox.localStorage;
    storage.setItem(QAZA_KEY, JSON.stringify({
      version: 3,
      cursor: 3,
      remaining: { fajr: 305, zuhr: 306, asr: 306, maghrib: 305, isha: 305 },
      history: [
        { namaz: 'fajr', date: '2026-12-25', source: 'done' },
        { namaz: 'zuhr', date: '2026-12-26', source: 'done' },
      ],
    }));
    // Локальное 01:00 UTC+5 — день каза ещё 25 декабря
    freezeNow(app, 2026, 12, 26, 1, 0);

    const qaza = app.context.loadQaza(true);
    assert.equal(JSON.stringify(qaza.history),
      JSON.stringify([{ namaz: 'fajr', date: '2026-12-25', source: 'done' }]),
      'в истории за сегодня осталась запись не того дня каза');
  });
});

test('№21: h6 после отметки равен числу выполнений дня в журнале, а не в локальной истории', () => {
  const app = loadApp();
  const today = app.context.kazaDayFor(new Date());
  // Журнал уже знает два выполнения сегодня (например, с другого устройства),
  // а локальная история каза пуста — раздел qaza отстал от журнала.
  app.sandbox.localStorage.setItem(QAZA_LOG_KEY, JSON.stringify({
    version: 1,
    since: today,
    entries: [
      { date: today, namaz: 'fajr', source: 'done' },
      { date: today, namaz: 'maghrib', source: 'done' },
    ],
  }));
  const qaza = app.context.loadQaza(true);

  assert.equal(app.context.markQazaDone(qaza, today), true, 'markQazaDone не удался');
  assert.equal(app.context.getRecord(today, 'h6'), 3,
    'h6 обязан равняться журналу дня (2 прежних + новое выполнение), а не длине истории');

  assert.equal(app.context.undoQazaDone(qaza, today), true, 'undoQazaDone не удался');
  assert.equal(app.context.getRecord(today, 'h6'), 2,
    'после отмены h6 обязан равняться оставшимся записям журнала дня');
});

test('№21: ручные добавления не входят в h6, даже если журнал — их единственный свидетель', () => {
  const app = loadApp();
  const today = app.context.kazaDayFor(new Date());
  app.sandbox.localStorage.setItem(QAZA_LOG_KEY, JSON.stringify({
    version: 1,
    since: today,
    entries: [
      { date: today, namaz: 'fajr', source: 'done' },
      { date: today, namaz: 'zuhr', source: 'manual' },
      { date: today, namaz: 'asr', source: 'done' },
    ],
  }));
  const qaza = app.context.loadQaza(true);

  assert.equal(app.context.markQazaDone(qaza, today), true, 'markQazaDone не удался');
  assert.equal(app.context.getRecord(today, 'h6'), 3,
    'ручные записи журнала не должны попадать в счётчик h6');
});
