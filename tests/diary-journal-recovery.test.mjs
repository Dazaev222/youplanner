// Новый браузер без localStorage не должен создавать второй журнал:
// сначала ищем существующий journalId на сервере и только потом генерируем.

import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';

import {
  createDiaryComposition,
  DIARY_JOURNAL_KEY_PREFIX,
} from '../js/harness/diary/composition.js';
import { createMemoryServer } from './helpers/diary-memory-server.mjs';

const UID = 'uid-owner';
const TOKEN = 'token';
const T0 = 1790000000000;

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

function compose({ server, storage, dbName }) {
  return createDiaryComposition({
    indexedDB: new IDBFactory(),
    storage,
    auth: { getUid: async () => UID, getToken: async () => TOKEN },
    transport: server.transport,
    clock: { now: () => T0 },
    dbName,
    crypto: globalThis.crypto,
  });
}

test('чистый браузер: существующий журнал находится на сервере и запоминается', async () => {
  const server = createMemoryServer();
  await server.transport._seed(`diaryV1/${UID}/journals/journal-existing/initialization`, {
    schemaVersion: 1,
    journalId: 'journal-existing',
    startedAtMs: T0,
    initialDurationMs: 0,
    createdAtMs: T0,
    timeZone: 'UTC',
    deviceId: 'device-old',
    acceptedAtMs: T0,
  });
  const storage = memoryStorage();

  const result = await compose({ server, storage, dbName: 'journal-recovery' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.journalId, 'journal-existing');
  assert.equal(storage.getItem(`${DIARY_JOURNAL_KEY_PREFIX}.${UID}`), 'journal-existing',
    'найденный id должен переживать перезагрузку');
});

test('ошибка сети при поиске журнала не создаёт новый journalId', async () => {
  const server = createMemoryServer();
  const storage = memoryStorage();
  server.state.offline = true;

  const result = await compose({ server, storage, dbName: 'journal-network-error' });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'ONLINE_REQUIRED');
  assert.equal(storage.getItem(`${DIARY_JOURNAL_KEY_PREFIX}.${UID}`), null,
    'id не должен появляться, пока сервер не подтвердил отсутствие журналов');
});

test('пустой сервер: журнал генерируется и запоминается как раньше', async () => {
  const server = createMemoryServer();
  const storage = memoryStorage();

  const result = await compose({ server, storage, dbName: 'journal-fresh' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.value.journalId, /^journal-[0-9a-f-]{36}$/);
  assert.equal(storage.getItem(`${DIARY_JOURNAL_KEY_PREFIX}.${UID}`),
    result.value.journalId);
});
