// Часы песочницы для сетевых тестов синка (в отличие от fake-timers.mjs —
// часов жестов с инъекцией в детектор): подменяют setTimeout/clearTimeout в
// loadApp через beforeLoad, чтобы не ждать SYNC_TIMEOUT_MS=20с реального
// времени. pending/clearAll/count — счётчики очереди: гард timeoutGuard
// ставит ровно один setTimeout на запрос и снимает его по завершении.

export function makeSandboxTimers() {
  const pending = [];
  let nextId = 1;

  return {
    // Стаб-замены для песочницы (loadApp({ beforeLoad }))
    setTimeout: (fn, ms) => {
      const id = nextId++;
      pending.push({ id, fn });
      void ms;
      return id;
    },
    clearTimeout: (id) => {
      const i = pending.findIndex((t) => t.id === id);
      if (i !== -1) pending.splice(i, 1);
    },
    // Сколько таймеров ждёт срабатывания — для проверок «таймер снят/жив».
    count: () => pending.length,
    // Снять все поставленные таймеры, вернуть число снятых.
    clearAll: () => {
      const n = pending.length;
      pending.length = 0;
      return n;
    },
    // Выполнить все поставленные таймеры; вернуть число сработавших.
    async flush() {
      let fired = 0;
      while (pending.length) {
        const due = pending.shift();
        await due.fn();
        fired += 1;
      }
      return fired;
    },
  };
}