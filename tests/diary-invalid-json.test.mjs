// Битый JSON от RTDB — ошибка ответа, а не «журнала нет»: пустой дневник
// нельзя показывать, если тело ответа оборвалось.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createFirebaseRestTransport,
} from '../js/harness/diary/composition.js';
import { createFirebaseRepository } from '../js/harness/diary/firebase-repository.js';

const DATABASE = 'https://example.firebaseio.com/root';

function brokenJsonResponse() {
  return {
    ok: true,
    status: 200,
    async json() {
      throw new SyntaxError('Unexpected end of JSON input');
    },
  };
}

test('оборванный JSON: transport.get возвращает ошибку ответа', async () => {
  const transport = createFirebaseRestTransport({
    fetchImpl: async () => brokenJsonResponse(),
    databaseUrl: DATABASE,
    getToken: async () => 'token',
  });
  const result = await transport.get('diaryV1/uid/journals/journal/events');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INVALID_RESPONSE');
  assert.match(result.error.message, /поврежд/);
});

test('readJournal не выдаёт битый ответ за отсутствие журнала', async () => {
  const transport = createFirebaseRestTransport({
    fetchImpl: async () => brokenJsonResponse(),
    databaseUrl: DATABASE,
    getToken: async () => 'token',
  });
  const repository = createFirebaseRepository({ transport });
  const result = await repository.readJournal({ uid: 'uid', journalId: 'journal' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INVALID_RESPONSE');
});

test('валидный null по-прежнему означает отсутствие журнала', async () => {
  const transport = createFirebaseRestTransport({
    fetchImpl: async () => ({ ok: true, status: 200, async json() { return null; } }),
    databaseUrl: DATABASE,
    getToken: async () => 'token',
  });
  const repository = createFirebaseRepository({ transport });
  const result = await repository.readJournal({ uid: 'uid', journalId: 'journal' });
  assert.equal(result.ok, true);
  assert.equal(result.value.present, false);
});
