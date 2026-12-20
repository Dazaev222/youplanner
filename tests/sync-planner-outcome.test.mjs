// Тесты исхода обмена по planner-узлу (аудит 2026-12-16, №49:
// js/sync/sync.js, syncToCloudNow → publishPlannerSnapshot).
//
// Дефект: результат публикации planner-узла отбрасывался. При упавшем
// planner-PUT (сеть, 412 после всех попыток, 5xx) на фоне успешного
// корневого PUT обмен считался удачей: noteCasExchangeOutcome видел только
// корневой ответ, гасил фоновый дожим, а операции оставались в outbox до
// следующей правки, события 'online' или перезагрузки страницы.
//
// RED на коде без фикса: тесты группы «дожим взведён» (сеть, 500, 412) —
// casRetryTimer остаётся null. Остальные — приёмка-регрессия: права (403)
// дожима не дают, как у корневого PUT; публикации, которая не начиналась,
// в исходе нет; пауза раздвигается за обмен, а не за каждый PUT.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const OWNER_KEY = 'youplanner.fb.owner';
const ENVELOPE_KEY = 'youplanner.planner.v1';

function mkTask(id, overrides) {
  return Object.assign({
    id: id,
    title: 'Задача ' + id,
    notes: '',
    due: '2026-12-16',
    doDate: null,
    priority: 2,
    done: false,
    doneAt: null,
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    order: 1,
    archived: false,
    schedule: null,
    scheduleUnsupported: false,
    previousOccurrenceId: null,
    generatedAt: null,
  }, overrides || {});
}

function seedOwner(app) {
  app.sandbox.localStorage.setItem(
    OWNER_KEY,
    JSON.stringify({ email: 'o@e', uid: 'uid-A' }),
  );
}

function outboxLength(app) {
  const env = JSON.parse(app.sandbox.localStorage.getItem(ENVELOPE_KEY));
  return env.outbox.length;
}

// Поллинг вместо одного длинного sleep: условие проверяем часто, как только
// выполнено — выходим. Таймаут — страховка от вечного ожидания на красном коде.
async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = predicate();
  while (!last && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    last = predicate();
  }
  return last;
}

function stopRetry(app) {
  app.run('if (casRetryTimer) { clearTimeout(casRetryTimer); casRetryTimer = null; }');
}

// Мини-модель RTDB: все узлы пустые, GET отвечает null с ETag. Корневой PUT
// отвечает по rootPut(), planner-PUT — по plannerPut(), чтение planner-узла —
// по plannerGet(): число — статус ответа, Error — сетевой сбой (fetch
// отклоняется). state.plannerNode — что отдаёт GET planner-узла телом.
// Узел бэкапов всегда отвечает 200.
function makeFetch(rootPut, plannerPut, plannerGet) {
  const readPlanner = plannerGet || function () { return 200; };
  const state = { plannerNode: null };
  const calls = [];
  const fetchImpl = function (url, opts) {
    const options = opts || {};
    const method = options.method || 'GET';
    const target = String(url);
    const isPlanner = target.indexOf('-planner') !== -1;
    const isBackups = target.indexOf('-backups') !== -1;
    calls.push({
      url: target,
      method: method,
      headers: options.headers || {},
      body: options.body === undefined ? null : options.body,
    });
    const etag = 'etag-' + (isPlanner ? 'planner' : isBackups ? 'backups' : 'root') + '-1';
    function response(status, value) {
      return {
        ok: status >= 200 && status < 300,
        status: status,
        headers: {
          get: function (name) {
            return String(name).toLowerCase() === 'etag' ? etag : null;
          },
        },
        json: function () { return Promise.resolve(value === undefined ? null : value); },
      };
    }
    if (isPlanner && method === 'GET') {
      const outcome = readPlanner();
      return outcome instanceof Error
        ? Promise.reject(outcome)
        : Promise.resolve(response(outcome, state.plannerNode));
    }
    if (method === 'PUT' && isPlanner) {
      const outcome = plannerPut();
      return outcome instanceof Error
        ? Promise.reject(outcome)
        : Promise.resolve(response(outcome));
    }
    if (method === 'PUT' && !isBackups) {
      const outcome = rootPut();
      return outcome instanceof Error
        ? Promise.reject(outcome)
        : Promise.resolve(response(outcome));
    }
    return Promise.resolve(response(200));
  };
  fetchImpl.calls = calls;
  fetchImpl.state = state;
  fetchImpl.rootPuts = function () {
    return calls.filter(function (c) {
      return c.method === 'PUT' && c.url.indexOf('firebaseio.com') !== -1 &&
        c.url.indexOf('-backups') === -1 && c.url.indexOf('-planner') === -1;
    });
  };
  fetchImpl.plannerPuts = function () {
    return calls.filter(function (c) {
      return c.method === 'PUT' && c.url.indexOf('-planner') !== -1;
    });
  };
  return fetchImpl;
}

// Общий сценарий «публикация упала, корень ушёл»: обмен завершён, корневой
// PUT один и успешный, planner-PUT предпринят, операции не подтверждены —
// и дожим обязан стоять. Возвращает приложение и заглушку.
async function failedPlannerPublish(plannerPut) {
  const fetchImpl = makeFetch(() => 200, plannerPut);
  const app = loadApp({ fetchImpl });
  app.context.setCASRetryBaseMs(30);
  seedOwner(app);
  assert.equal(app.context.saveTasks([mkTask('t1')]), true, 'saveTasks не удался');
  const outboxBefore = outboxLength(app);
  assert.ok(outboxBefore >= 1, 'outbox пуст до обмена');

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200, 'корневой PUT не успешен — сценарий не тот');
  assert.equal(fetchImpl.rootPuts().length, 1, 'корневой PUT должен уйти ровно один раз');
  assert.ok(fetchImpl.plannerPuts().length >= 1, 'planner-PUT не предпринимался');
  assert.equal(outboxLength(app), outboxBefore, 'outbox подтверждён без успешной публикации');
  assert.notEqual(app.run('casRetryTimer'), null,
    'дожим не взведён: сбой публикации planner не посчитан исходом обмена');
  return { app, fetchImpl };
}

// Дожим доотправляет: заглушка перестаёт отказывать, фоновый обмен повторяет
// публикацию, outbox подтверждается, дожим гаснет.
async function retryDelivers(app, fetchImpl) {
  const delivered = await waitFor(function () {
    return outboxLength(app) === 0 && app.run('syncExchange') === null;
  }, 2000);
  assert.ok(delivered, 'фоновый дожим не доотправил операции planner');
  assert.equal(app.run('casRetryTimer'), null, 'успех повтора не погасил дожим');
  assert.equal(app.run('casRetryDelay'), 30, 'успех повтора не вернул паузу на базу');
}

test('№49: planner-PUT упал по сети, корневой ушёл — дожим взведён и доотправляет', async () => {
  const script = { planner: 'network' };
  const { app, fetchImpl } = await failedPlannerPublish(() => {
    return script.planner === 'network' ? new Error('нет сети (тест)') : 200;
  });
  try {
    assert.equal(fetchImpl.plannerPuts().length, 1);
    assert.equal(app.run('casRetryDelay'), 30, 'первая неудача оставляет базовую паузу');
    script.planner = 'ok';
    await retryDelivers(app, fetchImpl);
  } finally {
    stopRetry(app);
  }
});

test('№49: planner-PUT отвечает 500, корневой ушёл — дожим взведён и доотправляет', async () => {
  const script = { planner: 'error' };
  const { app, fetchImpl } = await failedPlannerPublish(() => {
    return script.planner === 'error' ? 500 : 200;
  });
  try {
    script.planner = 'ok';
    await retryDelivers(app, fetchImpl);
  } finally {
    stopRetry(app);
  }
});

test('№49: planner-PUT исчерпал попытки 412, корневой ушёл — дожим взведён и доотправляет', async () => {
  const script = { planner: 'conflict' };
  const { app, fetchImpl } = await failedPlannerPublish(() => {
    return script.planner === 'conflict' ? 412 : 200;
  });
  try {
    assert.equal(fetchImpl.plannerPuts().length, 5,
      'за обмен должно быть ровно PLANNER_CAS_ATTEMPTS попыток');
    script.planner = 'ok';
    await retryDelivers(app, fetchImpl);
  } finally {
    stopRetry(app);
  }
});

test('№49: planner-PUT отвергнут по правам (403) — дожима нет, как у корневого PUT', async () => {
  const fetchImpl = makeFetch(() => 200, () => 403);
  const app = loadApp({ fetchImpl });
  app.context.setCASRetryBaseMs(30);
  seedOwner(app);
  assert.equal(app.context.saveTasks([mkTask('t1')]), true, 'saveTasks не удался');
  const outboxBefore = outboxLength(app);

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200);
  assert.equal(app.run('casRetryTimer'), null,
    'отказ по правам не лечится дожимом — иначе фон молотил бы сервер');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fetchImpl.plannerPuts().length, 1, 'фоновый обмен повторил planner-PUT');
  assert.equal(outboxLength(app), outboxBefore, 'outbox подтверждён без успешной публикации');
  stopRetry(app);
});

test('№49: публиковать нечего — planner в исход обмена не входит', async () => {
  const fetchImpl = makeFetch(() => 200, () => 200);
  const app = loadApp({ fetchImpl });
  seedOwner(app);

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200);
  assert.equal(app.run('casRetryTimer'), null, 'успешный обмен без публикации взвёл дожим');
  const plannerCalls = fetchImpl.calls.filter(function (c) {
    return c.url.indexOf('-planner') !== -1;
  });
  assert.equal(plannerCalls.length, 0, 'без содержимого planner-узел не запрашивается');
});

test('№49: корневой и planner-PUT упали в одном обмене — пауза раздвигается один раз', async () => {
  const fetchImpl = makeFetch(
    () => new Error('нет сети (тест)'),
    () => new Error('нет сети (тест)'),
  );
  const app = loadApp({ fetchImpl });
  app.context.setCASRetryBaseMs(30);
  seedOwner(app);
  assert.equal(app.context.saveTasks([mkTask('t1')]), true, 'saveTasks не удался');

  await app.context.syncToCloud();

  assert.notEqual(app.run('casRetryTimer'), null, 'сетевой сбой не взвёл дожим');
  assert.equal(app.run('casRetryDelay'), 30,
    'один обмен — один исход: первая неудача не удваивает паузу');
  stopRetry(app);
});

// ── Сорвавшееся чтение planner-узла (остаток №49, решение владельца
// 20.12.2026) ────────────────────────────────────────────────────────────────
// Сеть, 5xx и 412 на чтении — неудача обмена, дожим взводится: без
// прочитанного узла публикация не начиналась, корневой PUT уходил, и операции
// ждали в outbox следующей правки. 401/403 и прочие 4xx — не считаются (права
// и плохой запрос дожимом не лечатся, как у корневого PUT). Отказ хранилища
// при слиянии ('rejected') — тоже: это не сетевой сбой, публикация переносится.

// «Переполненный localStorage»: setItem бросает QuotaExceededError, когда в
// значении встречается маркер — как настоящая квота, запись не проходит
// частично.
function armQuota(app, marker) {
  const storage = app.sandbox.localStorage;
  const real = storage.setItem;
  storage.setItem = function (key, value) {
    if (String(value).indexOf(marker) !== -1) {
      const err = new Error('достигнут лимит localStorage (тест)');
      err.name = 'QuotaExceededError';
      throw err;
    }
    return real.call(storage, key, value);
  };
}

// Общий сценарий «чтение узла сорвалось, корень ушёл»: публикация не
// начиналась, операции не подтверждены — и дожим обязан стоять.
async function failedPlannerRead(readPlanner) {
  const fetchImpl = makeFetch(() => 200, () => 200, readPlanner);
  const app = loadApp({ fetchImpl });
  app.context.setCASRetryBaseMs(30);
  seedOwner(app);
  assert.equal(app.context.saveTasks([mkTask('t1')]), true, 'saveTasks не удался');
  const outboxBefore = outboxLength(app);
  assert.ok(outboxBefore >= 1, 'outbox пуст до обмена');

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200, 'корневой PUT не успешен — сценарий не тот');
  assert.equal(fetchImpl.rootPuts().length, 1);
  assert.equal(fetchImpl.plannerPuts().length, 0,
    'без прочитанного узла публикация не должна начинаться');
  assert.equal(outboxLength(app), outboxBefore, 'outbox подтверждён без публикации');
  assert.notEqual(app.run('casRetryTimer'), null,
    'дожим не взведён: сорвавшееся чтение planner-узла не посчитано исходом обмена');
  return { app, fetchImpl };
}

test('№49: чтение planner-узла упало по сети, корневой PUT ушёл — дожим взведён и доотправляет', async () => {
  const script = { read: 'network' };
  const { app, fetchImpl } = await failedPlannerRead(() => {
    return script.read === 'network' ? new Error('нет сети (тест)') : 200;
  });
  try {
    script.read = 'ok';
    await retryDelivers(app, fetchImpl);
  } finally {
    stopRetry(app);
  }
});

test('№49: чтение planner-узла отвечает 500 — дожим взведён и доотправляет', async () => {
  const script = { read: 'error' };
  const { app, fetchImpl } = await failedPlannerRead(() => {
    return script.read === 'error' ? 500 : 200;
  });
  try {
    script.read = 'ok';
    await retryDelivers(app, fetchImpl);
  } finally {
    stopRetry(app);
  }
});

test('№49: чтение planner-узла отвечает 412 — дожим взведён и доотправляет', async () => {
  const script = { read: 'conflict' };
  const { app, fetchImpl } = await failedPlannerRead(() => {
    return script.read === 'conflict' ? 412 : 200;
  });
  try {
    script.read = 'ok';
    await retryDelivers(app, fetchImpl);
  } finally {
    stopRetry(app);
  }
});

test('№49: чтение planner-узла отвергнуто по правам (403) — дожима нет, как у корневого PUT', async () => {
  const fetchImpl = makeFetch(() => 200, () => 200, () => 403);
  const app = loadApp({ fetchImpl });
  app.context.setCASRetryBaseMs(30);
  seedOwner(app);
  assert.equal(app.context.saveTasks([mkTask('t1')]), true, 'saveTasks не удался');
  const outboxBefore = outboxLength(app);

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200);
  assert.equal(app.run('casRetryTimer'), null,
    'отказ по правам не лечится дожимом — иначе фон молотил бы сервер');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fetchImpl.rootPuts().length, 1, 'фоновый обмен повторился при отказе по правам');
  assert.equal(outboxLength(app), outboxBefore);
  stopRetry(app);
});

test('№49: чтение planner-узла отвечает 429 (код вне решения) — не считается исходом обмена', async () => {
  const fetchImpl = makeFetch(() => 200, () => 200, () => 429);
  const app = loadApp({ fetchImpl });
  app.context.setCASRetryBaseMs(30);
  seedOwner(app);
  assert.equal(app.context.saveTasks([mkTask('t1')]), true, 'saveTasks не удался');
  const outboxBefore = outboxLength(app);

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200);
  assert.equal(app.run('casRetryTimer'), null,
    'код вне решения (сеть, 5xx, 412) дожимом не лечится');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fetchImpl.rootPuts().length, 1, 'фоновый обмен повторился на коде вне решения');
  assert.equal(outboxLength(app), outboxBefore);
  stopRetry(app);
});

test('№49: отказ хранилища при слиянии planner-узла — не исход обмена, дожима нет', async () => {
  const foreign = {
    schemaVersion: 1,
    entries: {
      fx: {
        id: 'fx',
        fields: {
          title: { value: 'ЧУЖАЯ-ДЛЯ-КВОТЫ', version: { counter: 9, actorId: 'devB' } },
        },
      },
    },
    settings: {},
    tombstones: {},
  };
  const fetchImpl = makeFetch(() => 200, () => 200);
  fetchImpl.state.plannerNode = foreign;
  const app = loadApp({ fetchImpl });
  app.context.setCASRetryBaseMs(30);
  app.run('globalThis.__storageErrors = 0; ' +
    'bus.on("storage:error", function () { globalThis.__storageErrors += 1; });');
  seedOwner(app);
  assert.equal(app.context.saveTasks([mkTask('t1')]), true, 'saveTasks не удался');
  const outboxBefore = outboxLength(app);
  armQuota(app, 'ЧУЖАЯ-ДЛЯ-КВОТЫ');

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200);
  assert.ok(app.run('globalThis.__storageErrors') >= 1,
    'сценарий не сработал: отказа записи слияния не было');
  assert.equal(fetchImpl.plannerPuts().length, 0,
    'публикация пошла поверх непринятого слияния');
  assert.equal(outboxLength(app), outboxBefore, 'outbox подтверждён без публикации');
  assert.equal(app.run('casRetryTimer'), null,
    'отказ локального хранилища взвёл дожим — повтор обмена хранилище не лечит');
  stopRetry(app);
});
