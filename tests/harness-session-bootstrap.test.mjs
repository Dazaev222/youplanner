// Bootstrap Bridge-сессии: сетевые RTDB-операции не могут стартовать, пока
// асинхронный refresh не вернул Bridge ID token. Тестирует реальный lifecycle
// gate из index.js без DOM и без сети.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = join(ROOT, 'js', 'harness', 'index.js');
const { bootstrapHarnessSession, createApprovalIo, runSessionTask } = await import(
  'file://' + INDEX_PATH);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('bootstrap ждёт Bridge ID token до запуска RTDB-операций', async () => {
  const refresh = deferred();
  const calls = [];
  const pending = bootstrapHarnessSession({
    getAccount: () => ({ uid: 'uid-owner' }),
    getAccessToken: () => refresh.promise,
    onAuthenticated: () => calls.push('rtdb'),
    onAuthRequired: () => calls.push('auth-required'),
  });

  assert.deepEqual(calls, [],
    'до успешного refresh нельзя создавать access GET или SSE-подписки');

  refresh.resolve('bridge-id-token');

  assert.equal(await pending, true);
  assert.deepEqual(calls, ['rtdb']);
});

test('bootstrap без Bridge ID token не запускает RTDB-операции', async () => {
  const calls = [];
  const started = await bootstrapHarnessSession({
    getAccount: () => ({ uid: 'uid-owner' }),
    getAccessToken: async () => null,
    onAuthenticated: () => calls.push('rtdb'),
    onAuthRequired: () => calls.push('auth-required'),
  });

  assert.equal(started, false);
  assert.deepEqual(calls, ['auth-required']);
});

test('bootstrap не сдаётся после null, если конкурентный refresh уже сохранил токен', async () => {
  let attempts = 0;
  const calls = [];
  const started = await bootstrapHarnessSession({
    getAccount: () => ({ uid: 'uid-owner' }),
    getAccessToken: async () => {
      attempts += 1;
      return attempts === 1 ? null : 'token-from-concurrent-refresh';
    },
    onAuthenticated: () => calls.push('rtdb'),
    onAuthRequired: () => calls.push('auth-required'),
  });

  assert.equal(started, true);
  assert.equal(attempts, 2, 'после null нужна повторная проверка сохранённого токена');
  assert.deepEqual(calls, ['rtdb']);
});

test('bootstrap без account не запрашивает токен', async () => {
  let requested = false;
  const calls = [];
  const started = await bootstrapHarnessSession({
    getAccount: () => null,
    getAccessToken: async () => { requested = true; return 'token'; },
    onAuthenticated: () => calls.push('rtdb'),
    onAuthRequired: () => calls.push('auth-required'),
  });

  assert.equal(started, false);
  assert.equal(requested, false);
  assert.deepEqual(calls, ['auth-required']);
});

function makeApprovalIo(adapter) {
  const session = { generation: 0, destroyed: false, connection: [] };
  const io = createApprovalIo({
    adapter: () => adapter,
    ownerUid: () => 'uid-owner',
    generation: () => session.generation,
    destroyed: () => session.destroyed,
    setConnection: (value) => session.connection.push(value),
  });
  return { io, session };
}

test('approvals read без Bridge ID token не делает RTDB-запрос', async () => {
  let readCalled = false;
  const adapter = {
    getAccessToken: async () => null,
    readApproval: async () => { readCalled = true; return { ok: true }; },
  };
  const { io, session } = makeApprovalIo(adapter);

  const result = await io.read('apr-1');

  assert.equal(result.ok, false);
  assert.equal(readCalled, false, 'URL без ?auth= не должен уходить');
  assert.deepEqual(session.connection, ['auth-expired']);
});

test('approvals decide без Bridge ID token не делает RTDB-запрос', async () => {
  let decideCalled = false;
  const adapter = {
    getAccessToken: async () => null,
    decideApproval: async () => { decideCalled = true; return { ok: true }; },
    serverNow: () => 1,
  };
  const { io } = makeApprovalIo(adapter);

  await assert.rejects(
    () => io.decide({ approvalId: 'apr-1', decision: 'approved', etag: 'e' }),
    (err) => { assert.equal(err.code, 'auth'); return true; });
  assert.equal(decideCalled, false, 'PATCH без ?auth= не должен уходить');
});

test('startSession ждёт bootstrap до запуска авторизованной сессии', () => {
  const source = readFileSync(INDEX_PATH, 'utf8');
  const startAt = source.indexOf('async function startSession()');
  const endAt = source.indexOf('/* --- Старт', startAt);
  assert.ok(startAt >= 0 && endAt > startAt, 'startSession не найден');
  const block = source.slice(startAt, endAt);
  const awaitAt = block.indexOf('await bootstrapHarnessSession');
  const readyAt = block.indexOf('startAuthenticatedSession');
  assert.ok(awaitAt >= 0, 'startSession должен ждать bootstrap');
  assert.ok(readyAt > awaitAt,
    'startAuthenticatedSession не может вызываться до ожидания токена');
  assert.doesNotMatch(block, /createAccess\s*\(|subscribeAll\s*\(/,
    'сетевой транспорт не создаётся в startSession до гейта');
});

test('dispatchTask без токена не вызывает sender.send и уходит в auth-expired', () => {
  const source = readFileSync(INDEX_PATH, 'utf8');
  const startAt = source.indexOf('async function dispatchTask(');
  const endAt = source.indexOf('async function sendTask(', startAt);
  assert.ok(startAt >= 0 && endAt > startAt, 'dispatchTask не найден');
  const block = source.slice(startAt, endAt);
  const tokenAt = block.indexOf('await adapter.getAccessToken()');
  const authAt = block.indexOf('enterAuthRequired()');
  const sendAt = block.indexOf('sender.send(');
  assert.ok(tokenAt >= 0, 'dispatchTask должен дождаться токена');
  assert.ok(authAt > tokenAt, 'без токена сессия переводится в auth-expired');
  assert.ok(sendAt > authAt, 'sender.send не может вызываться до проверки токена');
  assert.match(block, /if \(!token\)/,
    'null/пустой токен должен прерывать отправку');
});

test('runSessionTask поглощает ошибку sendVerification/refreshSession', async () => {
  let seen = null;
  const result = await runSessionTask(async () => {
    throw new Error('access отказан');
  }, (err) => { seen = err; });
  assert.equal(result, null);
  assert.equal(seen && seen.message, 'access отказан');

  const source = readFileSync(INDEX_PATH, 'utf8');
  assert.match(source, /runSessionTask\(sendVerification,/,
    'проверка контура должна обрабатывать отказ без unhandled rejection');
  assert.match(source, /runSessionTask\(refreshSession\)/,
    'возврат online не должен оставлять необработанный refreshSession');
});

test('успешная сессия убирает форму входа', () => {
  const source = readFileSync(INDEX_PATH, 'utf8');
  const startAt = source.indexOf('function startAuthenticatedSession()');
  const endAt = source.indexOf('async function startSession()', startAt);
  assert.ok(startAt >= 0 && endAt > startAt,
    'startAuthenticatedSession не найден');
  const block = source.slice(startAt, endAt);
  assert.match(block, /removeAuthPanel\(\)/,
    'после восстановления токена форма входа не должна оставаться');
});
