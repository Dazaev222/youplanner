// Кнопка «Назад» во время сохранения: выход блокируется, но причина видна
// в статусе дневника. Фоновая синхронизация не блокирует выход; черновик
// с несохранёнными правками по-прежнему требует подтверждения.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { leaveDecision, SAVING_MESSAGE } from '../js/harness/diary-ui/leave.js';

test('во время сохранения выход запрещён с явным статусом', () => {
  assert.deepEqual(leaveDecision({ saving: true }), {
    allowed: false,
    message: SAVING_MESSAGE,
  });
  assert.equal(SAVING_MESSAGE, 'Идёт сохранение. Подождите…');
});

test('сохранение блокирует выход даже при несохранённом черновике', () => {
  const decision = leaveDecision({ saving: true, dirty: true, confirmed: false });
  assert.equal(decision.allowed, false);
  assert.equal(decision.message, SAVING_MESSAGE,
    'сообщение о сохранении важнее вопроса о черновике');
});

test('черновик без подтверждения блокирует выход без статуса', () => {
  assert.deepEqual(leaveDecision({ dirty: true, confirmed: false }), {
    allowed: false,
    message: '',
  });
});

test('подтверждённый черновик и фоновая синхронизация не блокируют выход', () => {
  assert.deepEqual(leaveDecision({ dirty: true, confirmed: true }), {
    allowed: true,
    message: '',
  });
  assert.deepEqual(leaveDecision({ saving: false, dirty: false }), {
    allowed: true,
    message: '',
  });
});

test('canLeave показывает причину и не оставляет статус после выхода', async () => {
  const source = await readFile(
    new URL('../js/harness/diary-ui/index.js', import.meta.url), 'utf8');
  const match = source.match(/function canLeave\(\) \{([\s\S]*?)\n  \}/);
  assert.ok(match, 'не найден canLeave()');
  const body = match[1];

  assert.match(body, /leaveDecision\(/,
    'canLeave должен решать через общий leaveDecision');
  assert.match(body, /status\.textContent = decision\.message/,
    'причина блокировки должна попадать в роль-статус дневника');
  assert.match(body, /saving/,
    'canLeave должен определять сохранение по disabled primary');
  assert.match(body, /status\.textContent === SAVING_MESSAGE/,
    'статус сохранения снимается, когда выход снова разрешён');
});
