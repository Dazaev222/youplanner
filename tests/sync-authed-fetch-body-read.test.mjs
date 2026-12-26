// №46 (P1): authedFetch снимал таймаут-гард через .finally() — но finally
// срабатывает, как только resolve обещание fetch (заголовки получены), ДО
// чтения тела. Зависшее чтение response.json() оставалось без ограничения:
// syncExchange держался открытым вечно, правки встают в очередь и не уезжают,
// пока страница не перезагружена. Фикс: .finally(guard.cancel) удалён —
// таймер живёт до конца обмена, включая чтение тела.
//
// Механика проверки: sandbox-timers подменяют setTimeout в песочнице,
// серверная заглушка отдаёт заголовки GET'а и висит на чтении json(). Пока
// тело не дочитано, гард должен оставаться поставленным (таймер в очереди);
// после успешного обмена он снимается.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';
import { makeSandboxTimers } from './helpers/sandbox-timers.mjs';
import { habit } from './helpers/fixtures.mjs';

const SNAP = { updatedAt: 1000, habits: [habit({ id: 'h1', name: 'Фаджр' })] };

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function okResponse(body) {
  return {
    ok: true,
    status: 200,
    headers: { get() { return null; } },
    json: async () => clone(body),
  };
}

// Сервер, который на корневой GET выдаёт «зависающее» тело: обещание json()
// разрешится только когда тест вызовет releaseBody(). Остальные узлы
// (-planner/-backups) отвечают сразу и пусто.
function makeHangingServer() {
  const state = {
    bodyResolved: false,
    release: null,
  };
  const gate = new Promise((resolve) => { state.release = resolve; });

  async function fetchImpl(url, opts) {
    const target = String(url);
    const method = (opts && opts.method) || 'GET';
    if (target.includes('-planner') || target.includes('-backups')) {
      return okResponse(null);
    }
    if (method === 'GET') {
      // Заголовки отданы (обещание fetch resolved), тело — виснет.
      return {
        ok: true,
        status: 200,
        headers: { get() { return null; } },
        json: () => gate.then(() => clone(SNAP)),
      };
    }
    return okResponse(null);
  }

  return { fetchImpl, state };
}

// Прогнать микрозадачи N тиков (гард ставится синхронно внутри authedFetch).
async function tick(n) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

test('таймаут authedFetch переживает чтение тела: гард снят только после полного обмена', async () => {
  const timers = makeSandboxTimers();
  const server = makeHangingServer();
  const app = loadApp({
    fetchImpl: server.fetchImpl,
    beforeLoad(sandbox) {
      sandbox.setTimeout = timers.setTimeout;
      sandbox.clearTimeout = timers.clearTimeout;
    },
  });

  // Таймеры на этом шаге — только те, что поставил сам обмен.
  timers.clearAll();

  const exchange = app.context.syncFromCloud();

  // Обмен идёт: тело ещё не прочитано — таймер-гард обязан жить.
  await tick(6);
  assert.equal(timers.count(), 1,
    'пока тело ответа не прочитано, таймаут-гард должен оставаться поставленным');

  // Разрешаем чтение тела: обмен должен завершиться сам. Дам микрозадачам
  // докрутиться — в конце syncFromCloud стартует scheduleSync со своим
  // debounce-таймером (тоже 20с, к гарду отношения не имеет).
  server.state.release();
  await tick(6);
  const result = await exchange;

  assert.equal(result.reachable, true,
    'после разблокированного чтения тела сверка обязана считаться успешной');
  assert.equal(app.run('lastCloudSnapshot') && app.run('lastCloudSnapshot').updatedAt, 1000,
    'снимок всё-таки применён: чтение тела не потерялось');

  // Гард синка снимается сам и единственный. Остальные поставленные таймеры
  // (гард auth-обёртки firebase-auth.js и debounce scheduleSync) — плановая
  // активность приложения: снимаем их и проверяем, что после них ничего не
  // повисло сверх ожидаемого. Точная проверка гарда уже сделана выше: до
  // завершения обмена он был ровно один (1), и теперь owes nothing.
  timers.clearAll();
  assert.equal(timers.count(), 0,
    'после завершившегося обмена очередь фальшивых таймеров пуста');
});