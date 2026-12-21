// Тесты публикации planner-узла версии новее нашей (аудит 2026-12-16, №47:
// js/sync/sync.js — syncToCloudNow, publishPlannerSnapshot,
// applyPlannerNodeFromCloud).
//
// Дефект: план применения чужого узла возвращает null и для «применять
// нечего», и для «узел версии новее нашей» (normalizePlannerV1 → unsupported;
// контракт merge.js: неизвестная версия НЕ удаляется молча).
// applyPlannerNodeFromCloud превращал оба случая в 'unchanged', публикация
// шла — и PUT с If-Match по ETag чужого узла заменял его нашим снимком
// версии 1. То же в цикле 412: перечитанный после конфликта узел новой
// версии затирался следующей попыткой.
//
// RED на коде без фикса: тесты «не затирается» (первое чтение и перечитывание
// после 412) — planner-PUT уходит. Остальные — приёмка-регрессия: знакомая
// версия публикуется как раньше, битая метка версии перезаписывается как
// раньше, сверка оставляет локальный конверт целым.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const OWNER_KEY = 'youplanner.fb.owner';
const ENVELOPE_KEY = 'youplanner.planner.v1';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function mkTask(id) {
  return {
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
  };
}

function foreignEntry(value) {
  return {
    id: 'fx',
    fields: { title: { value: value, version: { counter: 9, actorId: 'devB' } } },
  };
}

// Узел версии 2 — «приложение будущей версии записало»
const FUTURE_NODE = {
  schemaVersion: 2,
  entries: { fx: foreignEntry('ИЗ-БУДУЩЕГО') },
  settings: {},
  tombstones: {},
};
// Знакомый узел версии 1
const KNOWN_NODE = {
  schemaVersion: 1,
  entries: { fx: foreignEntry('ЧУЖАЯ-ЗАДАЧА') },
  settings: {},
  tombstones: {},
};

function seedDeviceWithOutbox(app) {
  app.sandbox.localStorage.setItem(
    OWNER_KEY,
    JSON.stringify({ email: 'o@e', uid: 'uid-A' }),
  );
  assert.equal(app.context.saveTasks([mkTask('t1')]), true, 'saveTasks не удался');
  const env = JSON.parse(app.sandbox.localStorage.getItem(ENVELOPE_KEY));
  assert.ok(env.outbox.length >= 1, 'outbox пуст до обмена');
  return env.outbox.length;
}

function outboxLength(app) {
  return JSON.parse(app.sandbox.localStorage.getItem(ENVELOPE_KEY)).outbox.length;
}

function watchPlannerRejected(app) {
  app.run('globalThis.__plannerRejected = []; ' +
    'bus.on("planner:rejected", function (payload) { globalThis.__plannerRejected.push(payload); });');
}

function stopRetry(app) {
  app.run('if (casRetryTimer) { clearTimeout(casRetryTimer); casRetryTimer = null; }');
}

// Мини-модель RTDB с честной условной записью planner-узла: GET отдаёт узел
// и ETag, PUT со свежим If-Match пишет узел, с чужим — 412. plannerConflicts:
// первые N PUT отвечают 412 и кладут в узел очередной снимок из conflictNodes
// («другое устройство успело записать между нашим GET и PUT»). Корень пуст.
function makeFetch(cfg) {
  const options = cfg || {};
  const state = {
    plannerNode: options.plannerNode === undefined ? null : options.plannerNode,
    plannerConflicts: options.plannerConflicts || 0,
    root: options.root === undefined ? null : options.root,
  };
  const conflictNodes = (options.conflictNodes || []).slice();
  let seq = 1;
  let plannerEtag = 'etag-planner-1';
  const calls = [];
  const plannerPuts = [];
  const okPlannerPuts = [];

  function response(status, etag, value) {
    return {
      ok: status >= 200 && status < 300,
      status: status,
      headers: {
        get: function (name) {
          return String(name).toLowerCase() === 'etag' ? etag : null;
        },
      },
      json: function () { return Promise.resolve(clone(value)); },
    };
  }

  const fetchImpl = function (url, opts) {
    const request = opts || {};
    const method = request.method || 'GET';
    const target = String(url);
    const headers = request.headers || {};
    const isPlanner = target.indexOf('-planner') !== -1;
    const isBackups = target.indexOf('-backups') !== -1;
    calls.push({
      url: target,
      method: method,
      headers: headers,
      body: request.body === undefined ? null : request.body,
    });
    if (isPlanner) {
      if (method === 'GET') {
        return Promise.resolve(response(200, plannerEtag, state.plannerNode));
      }
      const body = JSON.parse(request.body);
      plannerPuts.push({ body: body, ifMatch: headers['If-Match'] });
      if (state.plannerConflicts > 0) {
        state.plannerConflicts -= 1;
        state.plannerNode = conflictNodes.shift() || null;
        seq += 1;
        plannerEtag = 'etag-planner-' + seq;
        return Promise.resolve(response(412, null, { error: 'conflict' }));
      }
      if (headers['If-Match'] !== undefined && headers['If-Match'] !== plannerEtag) {
        return Promise.resolve(response(412, null, { error: 'conflict' }));
      }
      state.plannerNode = body;
      seq += 1;
      plannerEtag = 'etag-planner-' + seq;
      okPlannerPuts.push(body);
      return Promise.resolve(response(200, plannerEtag, null));
    }
    if (isBackups) return Promise.resolve(response(200, null, null));
    if (method === 'GET') return Promise.resolve(response(200, 'etag-root-1', state.root));
    return Promise.resolve(response(200, 'etag-root-1', null));
  };
  fetchImpl.state = state;
  fetchImpl.calls = calls;
  fetchImpl.plannerPuts = plannerPuts;
  fetchImpl.okPlannerPuts = okPlannerPuts;
  return fetchImpl;
}

test('№47: planner-узел версии новее нашей не затирается публикацией', async () => {
  const fetchImpl = makeFetch({ plannerNode: FUTURE_NODE });
  const app = loadApp({ fetchImpl });
  watchPlannerRejected(app);
  const outboxBefore = seedDeviceWithOutbox(app);

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200, 'корневой PUT независим и обязан уйти');
  assert.equal(fetchImpl.plannerPuts.length, 0,
    'план применения отверг узел новой версии, а публикация всё равно отправила PUT: ' +
    'узел будущей версии затёрт снимком версии 1');
  assert.equal(outboxLength(app), outboxBefore, 'outbox подтверждён без публикации');
  assert.equal(app.run('casRetryTimer'), null,
    'узел новее нашей версии — условие постоянное до обновления приложения, дожим не нужен');
  assert.equal(JSON.stringify(app.run('globalThis.__plannerRejected')), '[{"unsupported":true}]',
    'диагностика planner:rejected с unsupported: true не ушла или ушла иначе');
});

test('№47: в цикле 412 перечитанный узел новой версии не затирается следующей попыткой', async () => {
  const fetchImpl = makeFetch({ plannerConflicts: 1, conflictNodes: [FUTURE_NODE] });
  const app = loadApp({ fetchImpl });
  const outboxBefore = seedDeviceWithOutbox(app);

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200);
  assert.equal(fetchImpl.plannerPuts.length, 1,
    'после перечитывания узла новой версии цикл повторил PUT: попыток ' +
    fetchImpl.plannerPuts.length);
  assert.equal(fetchImpl.okPlannerPuts.length, 0,
    'узел будущей версии затёрт снимком версии 1 по свежему If-Match');
  assert.equal(outboxLength(app), outboxBefore, 'outbox подтверждён без публикации');
  assert.equal(app.run('casRetryTimer'), null,
    'остановленная публикация посчитана неудачей обмена и взвела дожим');
});

test('№47: planner-узел знакомой версии сливается и публикуется как раньше', async () => {
  const fetchImpl = makeFetch({ plannerNode: KNOWN_NODE });
  const app = loadApp({ fetchImpl });
  watchPlannerRejected(app);
  seedDeviceWithOutbox(app);

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200);
  assert.equal(fetchImpl.okPlannerPuts.length, 1, 'публикация знакомого узла не состоялась');
  const ids = Object.keys(fetchImpl.okPlannerPuts[0].entries);
  for (const id of ['t1', 'fx']) {
    assert.ok(ids.indexOf(id) !== -1, 'в опубликованном снимке нет записи «' + id + '»');
  }
  assert.equal(outboxLength(app), 0, 'outbox не подтверждён после успешной публикации');
  assert.equal(JSON.stringify(app.run('globalThis.__plannerRejected')), '[]',
    'знакомый узел не должен отвергаться');
});

test('№47: битая метка версии (не число новее нашей) перезаписывается, как раньше', async () => {
  // Строка вместо числа — не «версия новее», а мусор: normalizePlannerV1
  // помечает его broken-version без признака unsupported. Решение владельца
  // (20.12.2026): такие узлы публикуются поверх, как раньше.
  const broken = Object.assign({}, KNOWN_NODE, { schemaVersion: '1' });
  const fetchImpl = makeFetch({ plannerNode: broken });
  const app = loadApp({ fetchImpl });
  watchPlannerRejected(app);
  seedDeviceWithOutbox(app);

  const response = await app.context.syncToCloud();

  assert.equal(response && response.status, 200);
  assert.equal(fetchImpl.okPlannerPuts.length, 1, 'узел с битой меткой версии перестал публиковаться');
  assert.equal(fetchImpl.okPlannerPuts[0].schemaVersion, 1);
  assert.equal(JSON.stringify(app.run('globalThis.__plannerRejected')), '[{"unsupported":false}]');
});

// Б-2: тост о неподдерживаемой версии planner-узла. Событие приходит на
// каждой сверке и попытке публикации, поэтому тост — один раз за сеанс, а
// текст называет причину (Матрица не публикуется) и действие (обновить
// приложение).
test('Б-2: planner:rejected с unsupported: true показывает тост один раз за сеанс', () => {
  const app = loadApp();
  app.run('bus.emit("planner:rejected", { unsupported: true })');
  assert.equal(app.toastNode.hidden, false,
    'тост о неподдерживаемой версии planner-узла не показан');
  assert.match(app.toastNode.textContent, /Матриц/i,
    'тост обязан назвать причину — Матрица не публикуется');
  assert.match(app.toastNode.textContent, /обновите приложение/i,
    'тост обязан назвать действие — обновить приложение');

  // Сброс тоста как после скрытия по таймеру: повторное событие не должно
  // показать его снова — один раз за сеанс.
  app.toastNode.hidden = true;
  app.toastNode.textContent = '';
  app.run('bus.emit("planner:rejected", { unsupported: true })');
  assert.equal(app.toastNode.hidden, true, 'повторное событие продублировало тост');
  assert.equal(app.toastNode.textContent, '', 'повторное событие переписало тост');
  app.run('hideToast()');
});

test('Б-2: planner:rejected без unsupported тост не показывает', () => {
  const app = loadApp();
  app.run('bus.emit("planner:rejected", { unsupported: false })');
  app.run('bus.emit("planner:rejected", {})');
  app.run('bus.emit("planner:rejected")');
  assert.equal(app.toastNode.hidden, true,
    'событие без unsupported: true не должно показывать тост');
  assert.equal(app.toastNode.textContent, '');
});

test('№47: сверка с planner-узлом новой версии оставляет локальный конверт целым', async () => {
  const fetchImpl = makeFetch({
    plannerNode: FUTURE_NODE,
    root: { updatedAt: 500, habits: [], records: {} },
  });
  const app = loadApp({ fetchImpl });
  seedDeviceWithOutbox(app);
  const envelopeBefore = app.sandbox.localStorage.getItem(ENVELOPE_KEY);

  await app.context.syncFromCloud();

  assert.equal(app.sandbox.localStorage.getItem(ENVELOPE_KEY), envelopeBefore,
    'узел новой версии изменил локальный конверт');
  assert.equal(fetchImpl.plannerPuts.length, 0);
});
