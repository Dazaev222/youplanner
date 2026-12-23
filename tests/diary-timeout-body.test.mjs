// №32 (сверка CODE_AUDIT_2026-12-16, строка 32): fetch резолвится на заголовке
// ответа раньше тела; прежний finally снимал таймер до чтения readBody —
// «висящее» тело держало операцию вечно. Таймаут должен покрывать чтение тела:
// abort() разрывает и его, get/create возвращают TIMEOUT вместо вечного ожидания.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createFirebaseRestTransport,
} from '../js/diary/composition.js';

const DATABASE = 'https://example.firebaseio.com/root';

// Мок-ответ как у настоящего fetch: тело читается в фоне, abort() отменяет
// и его (в реальном fetch обрыв соединения прерывает чтение потока).
function stalledBodyResponse(signal) {
  return {
    ok: true,
    status: 200,
    text: () => new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        return;
      }
      if (signal) {
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }
    }),
  };
}

test('№32: GET-resolve с висящим text() → TIMEOUT после дедлайна, не вечность', async () => {
  let capturedSignal = null;
  const transport = createFirebaseRestTransport({
    fetchImpl: async (_url, options = {}) => {
      capturedSignal = options.signal ?? null;
      return stalledBodyResponse(capturedSignal);
    },
    databaseUrl: DATABASE,
    getToken: async () => 'token',
    timeoutMs: 50,
  });

  const started = Date.now();
  const result = await transport.get('diaryV1/uid/journals/journal/events');
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TIMEOUT',
    'вечное ожидание должно превращаться в честный TIMEOUT');
  assert.ok(elapsed >= 40, 'ответ ждать до дедлайна: было ' + elapsed + ' мс');
});

test('№32: PUT-resolve с висящим text() → TIMEOUT (create)', async () => {
  const transport = createFirebaseRestTransport({
    fetchImpl: async (_url, options = {}) => stalledBodyResponse(options.signal),
    databaseUrl: DATABASE,
    getToken: async () => 'token',
    timeoutMs: 50,
  });

  const result = await transport.create('diaryV1/uid/journals/journal', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TIMEOUT',
    'create при оборвавшемся теле — TIMEOUT, а не вечное ожидание');
});

test('№32: битое тело через json()-фолбэк → INVALID_RESPONSE (не молчаливый null)', async () => {
  const transport = createFirebaseRestTransport({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected end of JSON input'); },
    }),
    databaseUrl: DATABASE,
    getToken: async () => 'token',
  });

  const result = await transport.get('diaryV1/uid/journals/journal/events');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INVALID_RESPONSE',
    'битый JSON — ошибка ответа, journal не считается отсутствующим');
});

test('№32: нормальный ответ (text/json) не ломается после смены чтения тела', async () => {
  const withText = createFirebaseRestTransport({
    fetchImpl: async () => ({
      ok: true, status: 200,
      text: async () => '{"value":42}',
    }),
    databaseUrl: DATABASE,
    getToken: async () => 'token',
  });
  const read = await withText.get('diaryV1/uid/journals/journal');
  assert.equal(read.ok, true);
  assert.deepEqual(read.value, { value: 42 });

  // Мок без text(): фолбэк на json(), тот же контракт.
  const withJsonOnly = createFirebaseRestTransport({
    fetchImpl: async () => ({
      ok: true, status: 200,
      json: async () => ({ fallback: true }),
    }),
    databaseUrl: DATABASE,
    getToken: async () => 'token',
  });
  const created = await withJsonOnly.create('diaryV1/uid/journals/journal', { name: 'j' });
  assert.equal(created.ok, true);
});