// Гонка вкладок: у каждой вкладки свой ownerId, поэтому lease в общем
// IndexedDB видит чужой захват, а не «свой же». Дефолт 'sync' запрещён.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { IDBFactory } from 'fake-indexeddb';

import { createDiaryStore } from '../js/harness/diary/indexeddb-store.js';
import { createSyncQueue } from '../js/harness/diary/sync.js';

const UID = 'uid-tab';
const JOURNAL = 'journal-tab';
const NOW = 1790000000000;

const EMPTY_JOURNAL = {
  present: false,
  initialization: null,
  events: {},
  triggerCreations: {},
  mutations: {},
  analyses: {},
};

test('две вкладки на одном IndexedDB: вторая не проходит lease, пока первая в сети', async () => {
  const indexedDB = new IDBFactory();
  const store = createDiaryStore({ indexedDB, name: 'tab-race', clock: { now: () => NOW } });
  await store.open();

  let readStarted;
  const started = new Promise((resolve) => { readStarted = resolve; });
  let releaseRead;
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const repository = {
    async readJournal() {
      readStarted();
      await gate;
      return { ok: true, value: EMPTY_JOURNAL };
    },
  };

  const tabA = createSyncQueue({ store, repository, clock: { now: () => NOW } });
  const tabB = createSyncQueue({ store, repository, clock: { now: () => NOW } });

  const first = tabA.synchronize({ uid: UID, journalId: JOURNAL });
  await started; // первая вкладка уже держит lease и ждёт сеть

  const secondPromise = tabB.synchronize({ uid: UID, journalId: JOURNAL });
  const raced = await Promise.race([
    secondPromise.then((value) => ({ value })),
    new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 300)),
  ]);

  releaseRead();
  const firstResult = await first;
  assert.equal(firstResult.ok, true);
  assert.equal(raced.timeout, undefined,
    'вторая вкладка не должна доходить до сети, пока lease занят');

  const second = raced.value;
  assert.equal(second.ok, true);
  assert.equal(second.value.skipped, 'lease');
  assert.equal(typeof second.value.holder, 'string');
});

test('ownerId вкладки больше не равен литералу sync', async () => {
  const source = await readFile(
    new URL('../js/harness/diary/sync.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /ownerId\s*=\s*'sync'/,
    'дефолт sync делал lease бессмысленным для двух вкладок');
  assert.match(source, /newId\(|ownerId/,
    'ownerId должен генерироваться на вкладку');
});
