// Статус дневника: «Данные синхронизированы» нельзя показывать, пока в
// очереди есть неотправленные записи (pending/sending/unknown/blocked).

import test from 'node:test';
import assert from 'node:assert/strict';

import { syncStatusText } from '../js/harness/diary-ui/status.js';

const SYNCED = 'Данные синхронизированы';

test('sending в очереди не даёт статус «синхронизировано»', () => {
  const text = syncStatusText({
    ok: true, value: { pending: 0, sending: 1, unknown: 0, blocked: 0 },
  });
  assert.notEqual(text, SYNCED);
  assert.match(text, /Отправка/);
});

test('pending, unknown и blocked тоже блокируют статус', () => {
  const cases = [
    { pending: 1, sending: 0, unknown: 0, blocked: 0 },
    { pending: 0, sending: 0, unknown: 1, blocked: 0 },
    { pending: 0, sending: 0, unknown: 0, blocked: 1 },
  ];
  for (const value of cases) {
    assert.notEqual(syncStatusText({ ok: true, value }), SYNCED,
      `очередь ${JSON.stringify(value)} не пуста`);
  }
});

test('пустая очередь — «Данные синхронизированы»', () => {
  assert.equal(syncStatusText({
    ok: true, value: { pending: 0, sending: 0, unknown: 0, blocked: 0 },
  }), SYNCED);
});
