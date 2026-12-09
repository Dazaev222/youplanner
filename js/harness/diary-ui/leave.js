// Решение о выходе из дневника без DOM: его использует canLeave().
// saving — открыт редактор и его primary-кнопка в disabled (идёт commit);
// такой выход прервал бы обработку результата сохранения, поэтому
// блокируем и говорим причину. Фоновая синхронизация сюда не входит:
// черновик уже в памяти формы, и выход не прерывает критическую операцию.

export const SAVING_MESSAGE = 'Идёт сохранение. Подождите…';

export function leaveDecision({ saving = false, dirty = false, confirmed = true } = {}) {
  if (saving) return { allowed: false, message: SAVING_MESSAGE };
  if (dirty && !confirmed) return { allowed: false, message: '' };
  return { allowed: true, message: '' };
}
