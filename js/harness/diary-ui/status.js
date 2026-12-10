// Текст статуса синхронизации дневника — одна точка правды для UI и тестов.
//
// «Данные синхронизированы» допустимо только при пустой неотправленной
// очереди: pending, sending, unknown и blocked одинаково означают, что часть
// записей ещё не на сервере. acknowledged в outbox остаётся, но доставленной
// записи он не мешает.

import { message } from './dom.js';

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

export function syncStatusText(result) {
  if (!result || result.ok !== true) return message(result && result.error);

  const value = result.value || {};
  const pending = count(value.pending);
  const sending = count(value.sending);
  const unknown = count(value.unknown);
  const blocked = count(value.blocked);

  if (blocked) return 'Есть заблокированные записи · проверьте данные';
  if (value.skipped) return 'Синхронизация уже выполняется';
  if (sending) return 'Отправка ещё выполняется';
  if (unknown) return 'Результат отправки уточняется';
  if (pending) return `Ожидает отправки: ${pending}`;
  return 'Данные синхронизированы';
}
