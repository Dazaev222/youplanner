// Мелкие оптимизации (аудит 2026-12-16, №67/68/70): поведение прежнее,
// уходит только лишняя работа.
//
// №67: промпт анализа ИИ дважды нёс частоты причин — на верхнем уровне
// статистики и снова внутри periods.allTime.
// №68: pushUnique при импорте дневника заново сериализовал весь накопленный
// список на каждый элемент (квадрат на больших планах).
// №70: applyPlannerOperation дважды проходил снимок: normalizePlannerV1 и
// затем mergePlannerV1 с пустой правой стороной.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildAnalysisDataset, requestAnalysis } from '../js/diary/analysis.js';
import { executeImport } from '../js/diary/backup.js';
import {
  PLANNER_SCHEMA_VERSION,
  applyPlannerOperation,
  mergePlannerV1,
  normalizePlannerV1,
  plannerCanonicalJson,
} from '../js/sync/merge.js';

const T0 = Date.parse('2026-01-01T00:00:00Z');
const DAY = 86400000;

function entry(id, fields) {
  return { id: id, fields: fields };
}

function fld(value, counter, actor) {
  return { value: value, version: { counter: counter, actorId: actor } };
}

function v(counter, actor) {
  return { counter: counter, actorId: actor };
}

function canon(value) {
  return plannerCanonicalJson(value);
}

test('№67: частоты причин в промпте анализа не дублируются в periods.allTime', async () => {
  const reason = 'Уникальная причина стресса';
  const snapshot = {
    initialization: {
      schemaVersion: 1,
      journalId: 'journal-perf',
      startedAtMs: T0,
      initialDurationMs: 0,
      timeZone: 'Europe/Moscow',
      createdAtMs: T0,
      deviceId: 'device-a',
      acceptedAtMs: { '.sv': 'timestamp' },
    },
    events: {
      'event-1': {
        schemaVersion: 1,
        eventId: 'event-1',
        occurredAtMs: T0 + DAY,
        reason: reason,
        triggerId: 'trigger-stress',
        categoryPolicyOperationId: 'initial',
        deviceId: 'device-a',
        createdAtMs: T0 + DAY,
        acceptedAtMs: { '.sv': 'timestamp' },
      },
    },
    triggerCreations: {
      'trigger-stress': {
        schemaVersion: 1,
        triggerId: 'trigger-stress',
        name: 'Стресс',
        createdAtMs: T0,
        deviceId: 'device-a',
        acceptedAtMs: { '.sv': 'timestamp' },
      },
    },
    mutations: {},
    analyses: {},
    outbox: [],
    receipts: [],
  };
  const built = await buildAnalysisDataset({ snapshot: snapshot, nowMs: T0 + 40 * DAY });
  assert.equal(built.ok, true, JSON.stringify(built));
  const dataset = built.value;
  assert.deepEqual(dataset.statistics.reasonFrequencies, [{ value: reason, count: 1 }]);
  const allTime = dataset.statistics.periods.allTime;
  assert.equal(allTime.relapseCount, 1, 'скалярные метрики allTime сохранены');
  assert.equal(Object.prototype.hasOwnProperty.call(allTime, 'reasonFrequencies'), false,
    'allTime не дублирует reasonFrequencies верхнего уровня');
  assert.equal(Object.prototype.hasOwnProperty.call(allTime, 'triggerFrequencies'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(allTime, 'categoryFrequencies'), false);

  const calls = [];
  const result = await requestAnalysis({
    dataset: dataset,
    provider: {
      model: 'test-model',
      async complete(request) {
        calls.push(request);
        return {
          ok: true,
          value: {
            text: JSON.stringify({
              categories: [{ id: 'category-stress', name: 'Стресс' }],
              triggerMappings: [{ triggerId: 'trigger-stress', categoryId: 'category-stress' }],
              reasonGroups: [],
              summary: 'ok',
            }),
          },
        };
      },
    },
    keyStore: { getKey: async () => 'sk-test' },
    clock: { now: () => T0 + 40 * DAY },
    crypto: globalThis.crypto,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(calls.length, 1);
  const user = calls[0].messages.find((message) => message.role === 'user').content;
  const payload = JSON.parse(user.slice(user.indexOf('{')));
  assert.deepEqual(payload.statistics.reasonFrequencies, [{ value: reason, count: 1 }],
    'полный список частот в промпте остался');
  assert.equal(Object.prototype.hasOwnProperty.call(
    payload.statistics.periods.allTime, 'reasonFrequencies'), false);
  assert.equal(user.split(reason).length - 1, 2,
    'причина в промпте ровно дважды: в событии и в одном списке частот');
  // Соседний месяц не совпадает с месяцем события — currentMonth причину не несёт.
  assert.deepEqual(payload.statistics.periods.currentMonth.reasonFrequencies, []);
});

test('№68: импорт с большим числом уникальных skipped не сериализует список квадратично', async () => {
  const skipped = [];
  for (let i = 0; i < 600; i += 1) {
    skipped.push({
      kind: 'event',
      id: 'event-' + i,
      path: 'events/event-' + i,
      reason: 'equivalent-domain-record',
    });
  }
  // Дубликат в конце плана обязан отсечься, как и раньше.
  skipped.push({ ...skipped[0] });
  let savedProgress = null;
  const store = {
    async readImportProgress() { return null; },
    async saveImportProgress(args) { savedProgress = args.progress; return { ok: true, value: true }; },
    async readSnapshot() { return {}; },
    async commitLocalCreate() { return { ok: true, value: true }; },
  };
  const plan = {
    sessionId: 'session-perf',
    journalId: 'journal-perf',
    originImportId: 'import-perf',
    entries: [],
    skipped: skipped,
    conflicts: [],
    blockedDependencies: [],
    requiresSeparateConsent: [],
  };

  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = function (...args) {
    stringifyCalls += 1;
    return originalStringify.apply(this, args);
  };
  let report;
  try {
    report = await executeImport({
      plan: plan,
      store: store,
      repository: {},
      clock: { now: () => 1 },
      uid: 'uid-owner',
      journalId: 'journal-perf',
    });
  } finally {
    JSON.stringify = originalStringify;
  }

  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.value.skippedDuplicates, 600, 'дубликат отсечён, порядок уникальных сохранён');
  assert.equal(savedProgress.skipped.length, 600);
  assert.equal(savedProgress.skipped[0].id, 'event-0');
  assert.equal(savedProgress.skipped[599].id, 'event-599');
  // По одному JSON.stringify на элемент плана (601) вместо квадрата сравнений.
  assert.ok(stringifyCalls < 3000,
    'pushUnique всё ещё пересериализует накопленный список: вызовов ' + stringifyCalls);
});

test('№70: applyPlannerOperation возвращает тот же снимок, что нормализация и слияние с пустой стороной', () => {
  const dirty = {
    schemaVersion: PLANNER_SCHEMA_VERSION,
    entries: {
      b: entry('b', { title: fld('Вторая', 2, 'A') }),
      a: entry('a', { title: fld('Первая', 1, 'A') }),
      gone: entry('gone', { title: fld('Удалённая', 3, 'A') }),
    },
    settings: { weekStart: fld(1, 4, 'A') },
    tombstones: { gone: { version: v(5, 'A'), deletedAt: '2026-11-05T08:00:00Z' } },
    extra: 'ignore',
  };
  const reference = mergePlannerV1(
    normalizePlannerV1(dirty).snapshot,
    { schemaVersion: PLANNER_SCHEMA_VERSION },
  );

  const stale = {
    opId: 'op-old',
    type: 'put',
    entryId: 'a',
    fields: { title: fld('Старая', 0, 'A') },
  };
  const result = applyPlannerOperation(dirty, stale);

  assert.equal(result.ok, true);
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'noop');
  assert.equal(canon(result.snapshot), canon(reference),
    'результат операции разошёлся с прежним проходом через mergePlannerV1');
  assert.equal(result.snapshot.entries.gone, undefined,
    'запись, скрытая надгробием, не возвращается');
  assert.deepEqual(Object.keys(result.snapshot.entries), ['a', 'b']);
  assert.equal(dirty.entries.gone.id, 'gone', 'входной снимок не мутируется');
  assert.equal(dirty.extra, 'ignore');
});
