// №36: стратегия квот IndexedDB.
// Оценка занятости (navigator.storage.estimate) null-безопасна: в песочнице
// navigator:{} и API может не быть. При занятости > ~80% квоты или при
// фактическом QuotaExceededError store выселяет производное/восстановимое
// (cache → старые acknowledged-квитанции → importSessions) и повторяет запись
// один раз. records и outbox не выселяются НИКОГДА.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';

import { createDiaryStore, estimateQuota } from '../js/diary/indexeddb-store.js';

const NOW = 1790000000000;
const UID = 'uid-owner-1';
const JOURNAL = 'journal-1';
const LOW = { usage: 100, quota: 1000 };

function eventRecord(id = 'event-a') {
  return {
    kind: 'event',
    id,
    payload: {
      schemaVersion: 1,
      eventId: id,
      occurredAtMs: NOW,
      reason: 'Причина',
      categoryPolicyOperationId: 'initial',
      deviceId: 'd',
      createdAtMs: NOW,
    },
  };
}

function outboxEntry(overrides = {}) {
  return {
    path: `diaryV1/${UID}/journals/${JOURNAL}/events/event-a`,
    operationId: 'operation-1',
    payload: { eventId: 'event-a' },
    dependencies: [],
    status: 'pending',
    attempts: 0,
    ...overrides,
  };
}

function quotaError() {
  const err = new Error('QuotaExceededError');
  err.name = 'QuotaExceededError';
  return err;
}

// Обёртка над настоящим fake-indexeddb: умеет ронять put в выбранные
// хранилища QuotaExceededError'ом (controller.failPuts[store] /
// controller.alwaysFail[store]) и запоминает очистку cache/receipts.
function makeQuotaFactory(inner, controller) {
  function wrapStore(store, storeName) {
    return new Proxy(store, {
      get(target, prop) {
        if (prop === 'put') {
          return (...args) => {
            if (controller.alwaysFail[storeName]) throw quotaError();
            if ((controller.failPuts[storeName] || 0) > 0) {
              controller.failPuts[storeName] -= 1;
              throw quotaError();
            }
            return target.put(...args);
          };
        }
        if (prop === 'clear') {
          return (...args) => {
            controller.cleared.push(storeName);
            if (storeName === 'cache') controller.cacheCleared = true;
            return target.clear(...args);
          };
        }
        if (prop === 'delete') {
          return (...args) => {
            controller.deletes[storeName] = (controller.deletes[storeName] || 0) + 1;
            return target.delete(...args);
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
      set(target, prop, value) { target[prop] = value; return true; },
    });
  }
  function wrapTx(tx) {
    return new Proxy(tx, {
      get(target, prop) {
        if (prop === 'objectStore') {
          return (storeName) => wrapStore(target.objectStore(storeName), storeName);
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
      set(target, prop, value) { target[prop] = value; return true; },
    });
  }
  function wrapDb(realDb) {
    return new Proxy(realDb, {
      get(target, prop) {
        if (prop === 'transaction') {
          return (names, mode) => wrapTx(target.transaction(names, mode));
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
  const wrappedDbs = new WeakMap();
  return {
    open(name, version) {
      const request = inner.open(name, version);
      return new Proxy(request, {
        get(target, prop) {
          if (prop === 'result' && target.result) {
            if (!wrappedDbs.has(target)) wrappedDbs.set(target, wrapDb(target.result));
            return wrappedDbs.get(target);
          }
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
        set(target, prop, value) { target[prop] = value; return true; },
      });
    },
  };
}

function makeController(estimate = LOW) {
  return {
    estimate,
    failPuts: {},
    alwaysFail: {},
    cacheCleared: false,
    cleared: [],
    deletes: {},
  };
}

function makeStore(controller) {
  const indexedDB = makeQuotaFactory(new IDBFactory(), controller);
  const navigator = controller.estimate === null
    ? {}
    : { storage: { estimate: async () => controller.estimate } };
  const store = createDiaryStore({
    indexedDB,
    name: 'quota-test-' + Math.random().toString(36).slice(2),
    clock: { now: () => NOW },
    navigator,
  });
  return { store };
}

// Засеваем при низкой занятости: так фикстуры не задевают политику выселения.
async function seedStore(store) {
  await store.open();
  const created = await store.commitLocalCreate({
    uid: UID, journalId: JOURNAL,
    records: [eventRecord('event-a')],
    outbox: [outboxEntry()],
  });
  assert.equal(created.ok, true, 'сид: commitLocalCreate обязан пройти');
  await store.saveCache({
    uid: UID, journalId: JOURNAL, key: 'cache-1', payload: { big: 'x'.repeat(64) },
  });
  await store.saveImportProgress({
    uid: UID, journalId: JOURNAL, sessionId: 'import-1',
    progress: { stage: 'events', done: 1, total: 5 },
  });
  await store.saveAnalysisDraft({
    uid: UID, journalId: JOURNAL, draftId: 'draft-1', payload: { summary: 'черновик' },
  });
  await store.saveReceipt({
    uid: UID, journalId: JOURNAL,
    path: `diaryV1/${UID}/journals/${JOURNAL}/events/event-a`,
    status: 'acknowledged', operationId: 'operation-1', acceptedAtMs: NOW - 100000,
  });
  await store.saveReceipt({
    uid: UID, journalId: JOURNAL,
    path: `diaryV1/${UID}/journals/${JOURNAL}/events/event-b`,
    status: 'pending', operationId: 'operation-2',
  });
}

/* --- estimateQuota: null-безопасность ------------------------------------- */

test('estimateQuota: отсутствует/бросает/мусор → null, валидный estimate → {usage, quota}', async () => {
  assert.equal(await estimateQuota(), null, 'без аргумента');
  assert.equal(await estimateQuota({}), null, 'navigator не передан');
  assert.equal(await estimateQuota({ navigator: {} }), null, 'StorageManager недоступен');
  assert.equal(await estimateQuota({ navigator: { storage: {} } }), null, 'estimate не функция');
  assert.equal(await estimateQuota({
    navigator: { storage: { estimate: () => { throw new Error('boom'); } } },
  }), null, 'синхронный бросок estimate');
  assert.equal(await estimateQuota({
    navigator: { storage: { estimate: async () => { throw new Error('boom'); } } },
  }), null, 'rejected estimate');
  assert.equal(await estimateQuota({
    navigator: { storage: { estimate: async () => ({}) } },
  }), null, 'пустой ответ браузера');
  assert.deepEqual(await estimateQuota({
    navigator: { storage: { estimate: async () => ({ usage: 42, quota: 100 }) } },
  }), { usage: 42, quota: 100 });
});

/* --- Высокая занятость: проактивное выселение + повтор ---------------------- */

test('№36 высокий usage + QuotaExceededError: cache выселяется, запись повторяется и успешна', async () => {
  const controller = makeController();
  const { store } = makeStore(controller);
  await seedStore(store);

  controller.estimate = { usage: 900, quota: 1000 };
  controller.failPuts.records = 1;
  const result = await store.commitLocalCreate({
    uid: UID, journalId: JOURNAL,
    records: [eventRecord('event-b')],
    outbox: [outboxEntry({ path: `diaryV1/${UID}/journals/${JOURNAL}/events/event-b`, operationId: 'op-b' })],
  });

  assert.equal(result.ok, true, 'после выселения cache запись обязана пройти');
  assert.equal(controller.cacheCleared, true, 'выселение cache сработало');
  assert.equal(await store.readCache({ uid: UID, journalId: JOURNAL, key: 'cache-1' }), null,
    'выселенный cache не читается');

  // records и outbox — неприкосновенны: и старые, и новая запись на месте.
  const snapshot = await store.readSnapshot({ uid: UID, journalId: JOURNAL });
  assert.ok(snapshot.events['event-a'], 'старая запись журнала обязана пережить выселение');
  assert.ok(snapshot.events['event-b'], 'новая запись журнала обязана сохраниться');
  assert.equal(snapshot.outbox.length, 2, 'обе записи outbox на месте');
  assert.equal((await store.readAnalysisDrafts({ uid: UID, journalId: JOURNAL })).length, 1,
    'analysisDrafts не выселяются');
});

test('№36 высокий usage выселяет importSessions и acknowledged-квитанции, но не pending', async () => {
  const controller = makeController();
  const { store } = makeStore(controller);
  await seedStore(store);

  controller.estimate = { usage: 950, quota: 1000 };
  const result = await store.commitLocalCreate({
    uid: UID, journalId: JOURNAL,
    records: [eventRecord('event-b')], outbox: [],
  });
  assert.equal(result.ok, true);
  assert.equal(controller.cacheCleared, true);

  assert.equal(await store.readImportProgress({
    uid: UID, journalId: JOURNAL, sessionId: 'import-1',
  }), null, 'importSessions выселены');
  const snapshot = await store.readSnapshot({ uid: UID, journalId: JOURNAL });
  assert.deepEqual(snapshot.receipts.map(r => r.status), ['pending'],
    'acknowledged-квитанция выселена, pending сохранена');
  assert.ok(snapshot.events['event-a'] && snapshot.events['event-b'],
    'records не пострадали');
});

/* --- Низкая занятость: поведение как раньше --------------------------------- */

test('№36 низкий usage: запись как раньше, ничего не выселяется', async () => {
  const controller = makeController();
  const { store } = makeStore(controller);
  await seedStore(store);

  const result = await store.commitLocalCreate({
    uid: UID, journalId: JOURNAL,
    records: [eventRecord('event-b')], outbox: [],
  });
  assert.equal(result.ok, true);
  assert.equal(controller.cacheCleared, false, 'при низком usage cache не выселяется');
  assert.deepEqual(controller.cleared, [], 'ничего не очищалось');
  assert.deepEqual(controller.deletes, {}, 'ничего не удалялось');
  assert.ok(await store.readCache({ uid: UID, journalId: JOURNAL, key: 'cache-1' }),
    'cache на месте');
  assert.ok(await store.readImportProgress({
    uid: UID, journalId: JOURNAL, sessionId: 'import-1',
  }), 'importSessions на месте');
});

/* --- Снова STORAGE_FULL → честная ошибка, records/outbox целы ---------------- */

test('№36 повторный STORAGE_FULL возвращает ошибку, records и outbox не выселяются', async () => {
  const controller = makeController();
  const { store } = makeStore(controller);
  await seedStore(store);

  controller.estimate = { usage: 990, quota: 1000 };
  controller.alwaysFail.records = true;
  const result = await store.commitLocalCreate({
    uid: UID, journalId: JOURNAL,
    records: [eventRecord('event-b')], outbox: [],
  });
  assert.equal(result.ok, false, 'повторный сбой квоты — не ложный успех');
  assert.equal(result.error.code, 'STORAGE_FULL');

  const snapshot = await store.readSnapshot({ uid: UID, journalId: JOURNAL });
  assert.ok(snapshot.events['event-a'], 'records не выселяются даже при STORAGE_FULL');
  assert.equal(snapshot.events['event-b'], undefined, 'незаписанной записи нет');
  assert.equal(snapshot.outbox.length, 1, 'outbox не выселяется даже при STORAGE_FULL');
});

/* --- Оценки нет (navigator:{}) — реактивное выселение после сбоя ------------- */

test('№36 без estimate: QuotaExceededError выселяет производное и повторяет запись', async () => {
  const controller = makeController(null);
  const { store } = makeStore(controller);
  await seedStore(store);

  controller.failPuts.records = 1;
  const result = await store.commitLocalCreate({
    uid: UID, journalId: JOURNAL,
    records: [eventRecord('event-b')], outbox: [],
  });
  assert.equal(result.ok, true, 'повтор после выселения обязан пройти');
  assert.equal(controller.cacheCleared, true, 'реактивное выселение сработало');
  assert.equal(await store.readCache({ uid: UID, journalId: JOURNAL, key: 'cache-1' }), null);
  const snapshot = await store.readSnapshot({ uid: UID, journalId: JOURNAL });
  assert.ok(snapshot.events['event-a'] && snapshot.events['event-b'],
    'records целы, новая запись сохранена');
  assert.equal(snapshot.outbox.length, 1, 'outbox цел');
});

/* --- saveAnalysisDraft/saveCache тоже восстанавливаются ---------------------- */

test('№36 saveCache и saveAnalysisDraft: QuotaExceededError → выселение → повтор → успех', async () => {
  const controller = makeController();
  const { store } = makeStore(controller);
  await seedStore(store);

  controller.estimate = { usage: 900, quota: 1000 };
  controller.failPuts.cache = 1;
  const savedCache = await store.saveCache({
    uid: UID, journalId: JOURNAL, key: 'k', payload: { v: 1 },
  });
  assert.equal(savedCache.ok, true, 'saveCache обязан восстановиться повтором');
  assert.deepEqual(await store.readCache({ uid: UID, journalId: JOURNAL, key: 'k' }), { v: 1 });

  controller.failPuts.analysisDrafts = 1;
  const draft = await store.saveAnalysisDraft({
    uid: UID, journalId: JOURNAL, draftId: 'draft-2', payload: { summary: 'x' },
  });
  assert.equal(draft.ok, true, 'saveAnalysisDraft обязан восстановиться повтором');
  const drafts = await store.readAnalysisDrafts({ uid: UID, journalId: JOURNAL });
  assert.ok(drafts.some(d => d && d.summary === 'x'), 'новый черновик сохранён');

  // А если места нет окончательно — saveCache возвращает fail, а не бросает.
  controller.alwaysFail.cache = true;
  const failed = await store.saveCache({
    uid: UID, journalId: JOURNAL, key: 'k2', payload: { v: 2 },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'STORAGE_FULL');
});
