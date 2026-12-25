// №37: REMOTE_MISSING — серверный журнал отсутствует (present:false), но
// локальное состояние не пустое. Раньше слияние молча ничего не сообщало и
// UI показывал обычный результат синхронизации; теперь в anomalies прохода
// появляется запись { code: 'REMOTE_MISSING', kind: 'journal' }.
// Пустой локальный дневник + пустой сервер аномалией НЕ считаются.

import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';

import { createDiaryStore } from '../js/diary/indexeddb-store.js';
import { createSyncQueue } from '../js/diary/sync.js';

const UID = 'uid-remote-missing';
const JOURNAL = 'journal-remote-missing';
const BASE = 1790000000000;

function emptyJournal(present = false) {
  return {
    present,
    initialization: null,
    events: {},
    triggerCreations: {},
    mutations: {},
    analyses: {},
  };
}

async function makeStore(dbName) {
  const indexedDB = new IDBFactory();
  const store = createDiaryStore({ indexedDB, name: dbName, clock: { now: () => BASE } });
  await store.open();
  return store;
}

function eventPayload(id, occurredAtMs) {
  return {
    schemaVersion: 1,
    eventId: id,
    occurredAtMs,
    reason: 'Причина',
    categoryPolicyOperationId: 'initial',
    deviceId: 'device',
    createdAtMs: occurredAtMs,
  };
}

test('локальный журнал есть, серверного нет → REMOTE_MISSING в аномалиях', async () => {
  const store = await makeStore('rm-has-local');
  const committed = await store.commitLocalCreate({
    uid: UID, journalId: JOURNAL,
    records: [{
      kind: 'event', id: 'event-rm', payload: eventPayload('event-rm', BASE + 1000),
    }],
    outbox: [],
  });
  assert.equal(committed.ok, true);

  const repository = { async readJournal() { return { ok: true, value: emptyJournal(false) }; } };
  const sync = createSyncQueue({ store, repository, clock: { now: () => BASE } });

  const result = await sync.synchronize({ uid: UID, journalId: JOURNAL });
  assert.equal(result.ok, true, JSON.stringify(result));
  const anomaly = result.value.anomalies.find((item) => item.code === 'REMOTE_MISSING');
  assert.ok(anomaly, 'ожидалась аномалия REMOTE_MISSING');
  assert.equal(anomaly.kind, 'journal');
  assert.equal(anomaly.id, JOURNAL);
});

test('только initialization локально тоже считается журналом', async () => {
  const store = await makeStore('rm-only-init');
  const initialized = { duration: '10:00', timeZone: 'Europe/Moscow', startedAtMs: BASE };
  const committed = await store.commitLocalCreate({
    uid: UID, journalId: JOURNAL,
    records: [{ kind: 'initialization', id: JOURNAL, payload: initialized }],
    outbox: [],
  });
  assert.equal(committed.ok, true);

  const repository = { async readJournal() { return { ok: true, value: emptyJournal(false) }; } };
  const sync = createSyncQueue({ store, repository, clock: { now: () => BASE } });

  const result = await sync.synchronize({ uid: UID, journalId: JOURNAL });
  assert.equal(result.ok, true);
  assert.ok(
    result.value.anomalies.some((item) => item.code === 'REMOTE_MISSING'),
    'локальная инициализация обязана давать REMOTE_MISSING');
});

test('пустой локальный дневник без REMOTE_MISSING', async () => {
  const store = await makeStore('rm-empty');
  const repository = { async readJournal() { return { ok: true, value: emptyJournal(false) }; } };
  const sync = createSyncQueue({ store, repository, clock: { now: () => BASE } });

  const result = await sync.synchronize({ uid: UID, journalId: JOURNAL });
  assert.equal(result.ok, true);
  assert.equal(
    result.value.anomalies.some((item) => item.code === 'REMOTE_MISSING'), false,
    'пустой локальный дневник не аномалия');
});

test('сервер присутствует → REMOTE_MISSING не возникает', async () => {
  const store = await makeStore('rm-present');
  await store.commitLocalCreate({
    uid: UID, journalId: JOURNAL,
    records: [{
      kind: 'event', id: 'event-rm2', payload: eventPayload('event-rm2', BASE + 1000),
    }],
    outbox: [],
  });

  const remote = emptyJournal(true);
  remote.initialization = { duration: '10:00', timeZone: 'Europe/Moscow', startedAtMs: BASE };
  const repository = { async readJournal() { return { ok: true, value: remote }; } };
  const sync = createSyncQueue({ store, repository, clock: { now: () => BASE } });

  const result = await sync.synchronize({ uid: UID, journalId: JOURNAL });
  assert.equal(result.ok, true);
  assert.equal(
    result.value.anomalies.some((item) => item.code === 'REMOTE_MISSING'), false);
});