// YP-F7: корневой PUT синхронизации не должен стирать существующий diaryV1.
// Проверяем точное содержимое дневника на сервере после PUT, без reload и
// повторной инициализации дневника. Весь транспорт — in-memory mock fetch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

const UID = 'uid-diary-owner';
const JOURNAL = 'journal-existing';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function diaryTree(eventId = 'event-existing') {
  return {
    [UID]: {
      journals: {
        [JOURNAL]: {
          initialization: {
            schemaVersion: 1,
            journalId: JOURNAL,
            ownerUid: UID,
            createdAtMs: 1790000000000,
            title: 'Существующий дневник',
          },
          events: {
            [eventId]: {
              schemaVersion: 1,
              eventId,
              occurredAtMs: 1790000001000,
              reason: 'Существующая запись',
              categoryPolicyOperationId: 'policy-existing',
              deviceId: 'device-existing',
              createdAtMs: 1790000001000,
            },
          },
          triggerCreations: {},
          mutations: {},
          analyses: {},
        },
      },
    },
  };
}

function rootSnapshot(diaryV1, updatedAt = 1000) {
  const root = { updatedAt };
  if (diaryV1 !== undefined) root.diaryV1 = diaryV1;
  return root;
}

function response(value, status = 200, etag = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return String(name).toLowerCase() === 'etag' ? etag : null;
      },
    },
    json: async () => clone(value),
  };
}

// Минимальная модель RTDB: GET возвращает снимок и ETag, PUT заменяет корень
// целиком только при совпадении If-Match. beforeRootPut моделирует чужую
// запись ровно между нашим GET и нашим PUT.
function makeRootServer(initialRoot, options = {}) {
  const useEtags = options.etags !== false;
  let root = clone(initialRoot);
  let etag = 'etag-root-1';
  let etagSeq = 1;
  const calls = [];
  const rootPutAttempts = [];
  const successfulRootPuts = [];

  function nextEtag() {
    etagSeq += 1;
    etag = `etag-root-${etagSeq}`;
  }

  function setRoot(value) {
    root = clone(value);
    if (useEtags) nextEtag();
  }

  async function fetchImpl(url, opts = {}) {
    const target = String(url);
    const method = opts.method || 'GET';
    const headers = opts.headers || {};
    const isBackups = target.includes('-backups');
    const isPlanner = target.includes('-planner');
    const call = {
      url: target,
      method,
      headers: clone(headers),
      body: opts.body === undefined ? null : opts.body,
    };
    calls.push(call);

    if (isPlanner) {
      return response(null);
    }
    if (isBackups) {
      if (method === 'GET') return response(null);
      return response(null);
    }
    if (method === 'GET') {
      return response(root, 200, useEtags ? etag : null);
    }
    if (method !== 'PUT') return response(null, 405);

    if (typeof options.beforeRootPut === 'function') {
      await options.beforeRootPut({ setRoot });
    }
    const ifMatch = headers['If-Match'];
    if (useEtags && ifMatch !== etag) {
      rootPutAttempts.push({
        status: 412,
        ifMatch: ifMatch === undefined ? null : ifMatch,
        body: JSON.parse(opts.body),
      });
      return response({ error: 'conflict' }, 412);
    }

    root = JSON.parse(opts.body);
    const body = clone(root);
    rootPutAttempts.push({
      status: 200,
      ifMatch: ifMatch === undefined ? null : ifMatch,
      body,
    });
    successfulRootPuts.push(body);
    if (useEtags) nextEtag();
    return response(null, 200, useEtags ? etag : null);
  }

  fetchImpl.calls = calls;
  fetchImpl.rootPutAttempts = () => rootPutAttempts;
  fetchImpl.successfulRootPuts = () => successfulRootPuts;
  fetchImpl.root = () => clone(root);
  fetchImpl.setRoot = setRoot;
  fetchImpl.rootGets = () => calls.filter((call) =>
    call.method === 'GET' && !call.url.includes('-backups') && !call.url.includes('-planner'));
  return fetchImpl;
}

function journalOf(tree) {
  return tree && tree[UID] && tree[UID].journals && tree[UID].journals[JOURNAL];
}

test('YP-F7: корневой PUT сохраняет существующие initialization и событие дневника', async () => {
  const diaryV1 = diaryTree();
  const server = makeRootServer(rootSnapshot(diaryV1));
  const app = loadApp({ fetchImpl: server });

  const result = await app.context.syncToCloud();

  assert.equal(result.status, 200);
  assert.equal(server.successfulRootPuts().length, 1);
  const body = server.successfulRootPuts()[0];
  assert.ok(body.diaryV1, 'корневое тело PUT не содержит diaryV1');
  assert.deepEqual(body.diaryV1, diaryV1, 'поддерево дневника изменено или потеряно');
  assert.deepEqual(journalOf(body.diaryV1).initialization,
    journalOf(diaryV1).initialization, 'initialization существующего дневника потеряна');
  assert.deepEqual(journalOf(body.diaryV1).events['event-existing'],
    journalOf(diaryV1).events['event-existing'], 'существующее событие дневника потеряно');
  assert.deepEqual(server.root().diaryV1, diaryV1,
    'RTDB-модель подтверждает потерю дневника после замены корня');
});

test('YP-F7: стартовая сверка запоминает diaryV1 для PUT при throttled backup', async () => {
  const diaryV1 = diaryTree();
  const server = makeRootServer(rootSnapshot(diaryV1));
  const app = loadApp({ fetchImpl: server });

  await app.context.syncFromCloud();
  // Следующий обмен не делает GET корня: backupCloudSnapshot вернёт null.
  app.run('lastBackupAt = Date.now()');
  await app.context.syncToCloud();

  assert.equal(server.rootGets().length, 1,
    'throttle не сработал: ожидался ровно один GET корня');
  const body = server.successfulRootPuts()[0];
  assert.ok(body.diaryV1, 'previous=null, но сохранённый снимок дневника не попал в PUT');
  assert.deepEqual(body.diaryV1, diaryV1);
});

test('YP-F7: throttle бэкапа (previous=null) использует последний прочитанный снимок', async () => {
  const diaryV1 = diaryTree();
  const server = makeRootServer(rootSnapshot(diaryV1));
  const app = loadApp({ fetchImpl: server });

  await app.context.syncToCloud();
  await app.context.syncToCloud();

  assert.equal(server.rootGets().length, 1,
    'второй обмен должен пропустить GET из-за throttle бэкапов');
  assert.equal(server.successfulRootPuts().length, 2);
  assert.deepEqual(server.successfulRootPuts()[1].diaryV1, diaryV1,
    'при previous=null последний снимок дневника не использован');
});

test('YP-F7: пустой корень после свежего GET не воскрешает старый diaryV1', async () => {
  const server = makeRootServer(rootSnapshot(diaryTree()));
  const app = loadApp({ fetchImpl: server });
  await app.context.syncToCloud();

  server.setRoot(null);
  // Только тестовая смена внутреннего гейта: заставляем backupCloudSnapshot
  // реально перечитать уже пустой корень вместо throttle.
  app.run('lastBackupAt = null');
  await app.context.syncToCloud();

  assert.equal(server.rootGets().length, 2, 'пустой корень не был перечитан');
  const body = server.successfulRootPuts().at(-1);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'diaryV1'), false,
    'после чтения пустого корня в PUT ушёл устаревший diaryV1');
});

test('YP-F7: чужой diaryV1 между GET и PUT вызывает 412 и сохраняется свежим', async () => {
  const oldDiary = diaryTree();
  const freshDiary = clone(oldDiary);
  freshDiary[UID].journals[JOURNAL].events['event-concurrent'] = {
    schemaVersion: 1,
    eventId: 'event-concurrent',
    occurredAtMs: 1790000002000,
    reason: 'Запись другого устройства',
    categoryPolicyOperationId: 'policy-concurrent',
    deviceId: 'device-concurrent',
    createdAtMs: 1790000002000,
  };
  let server;
  let foreignWritten = false;
  server = makeRootServer(rootSnapshot(oldDiary), {
    beforeRootPut() {
      if (foreignWritten) return;
      foreignWritten = true;
      server.setRoot(rootSnapshot(freshDiary, 2000));
    },
  });
  const app = loadApp({ fetchImpl: server });

  const result = await app.context.syncToCloud();

  assert.equal(result.status, 200);
  const attempts = server.rootPutAttempts();
  assert.deepEqual(attempts.map((attempt) => attempt.status), [412, 200],
    'изменение корня между GET и PUT не прошло через CAS 412');
  assert.equal(attempts[0].ifMatch, 'etag-root-1');
  assert.equal(attempts[1].ifMatch, 'etag-root-2',
    'повторный PUT не использует ETag свежего перечитывания');
  assert.deepEqual(attempts[1].body.diaryV1, freshDiary,
    'после 412 в тело попала устаревшая копия вместо свежего дерева');
  assert.deepEqual(server.root().diaryV1, freshDiary,
    'свежее дерево дневника не сохранено после CAS-повтора');
});

test('YP-F7: транспорт без ETag сохраняет прочитанный diaryV1 и не выдумывает If-Match', async () => {
  const diaryV1 = diaryTree();
  const server = makeRootServer(rootSnapshot(diaryV1), { etags: false });
  const app = loadApp({ fetchImpl: server });

  const result = await app.context.syncToCloud();

  assert.equal(result.status, 200);
  const attempt = server.rootPutAttempts()[0];
  assert.equal(attempt.ifMatch, null, 'без ETag не должен отправляться If-Match');
  assert.deepEqual(attempt.body.diaryV1, diaryV1,
    'даже без ETag прочитанный дневник должен сохраняться в теле PUT');
});

// Неизвестные верхнеуровневые ключи корня (например, раздел более новой версии
// приложения) корневой PUT обязан переносить из последнего прочитанного снимка:
// PUT заменяет узел целиком, и иначе такой ключ стёрся бы без следа.
const FUTURE_KEY = { schemaVersion: 7, items: { a: { title: 'из будущей версии' } } };

test('корневой PUT сохраняет неизвестный верхнеуровневый ключ из прочитанного снимка', async () => {
  const root = rootSnapshot(diaryTree());
  root.futureFeatureV2 = FUTURE_KEY;
  const server = makeRootServer(root);
  const app = loadApp({ fetchImpl: server });

  const result = await app.context.syncToCloud();

  assert.equal(result.status, 200);
  const body = server.successfulRootPuts()[0];
  assert.deepEqual(body.futureFeatureV2, FUTURE_KEY,
    'неизвестный ключ потерян при корневом PUT');
  assert.deepEqual(server.root().futureFeatureV2, FUTURE_KEY,
    'RTDB-модель подтверждает потерю неизвестного ключа');
});

test('неизвестный ключ не перекрывает разделы, которыми владеет клиент', async () => {
  const root = rootSnapshot(diaryTree(), 1000);
  root.futureFeatureV2 = FUTURE_KEY;
  root.sectionTs = { habits: 1000 };
  const server = makeRootServer(root);
  const app = loadApp({ fetchImpl: server });

  await app.context.syncToCloud();

  const body = server.successfulRootPuts()[0];
  assert.notEqual(body.updatedAt, 1000, 'updatedAt взят из чужого снимка вместо новой метки');
  assert.equal(body.sectionTs.records, 1000, 'нетронутый records должен сохранить метку серверного снимка');
});

test('legacy plannerV1 и backups из снимка по-прежнему не уезжают в корневой PUT', async () => {
  const root = rootSnapshot(diaryTree());
  root.plannerV1 = { schemaVersion: 1, entries: {} };
  root.backups = { 1: { updatedAt: 1 } };
  root.futureFeatureV2 = FUTURE_KEY;
  const server = makeRootServer(root);
  const app = loadApp({ fetchImpl: server });

  await app.context.syncToCloud();

  const body = server.successfulRootPuts()[0];
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'plannerV1'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'backups'), false);
  assert.deepEqual(body.futureFeatureV2, FUTURE_KEY);
});

test('неизвестный ключ, добавленный другим устройством между GET и PUT, сохраняется после 412', async () => {
  const fresh = rootSnapshot(diaryTree(), 2000);
  fresh.futureFeatureV2 = FUTURE_KEY;
  let server;
  let written = false;
  server = makeRootServer(rootSnapshot(diaryTree()), {
    beforeRootPut() {
      if (written) return;
      written = true;
      server.setRoot(fresh);
    },
  });
  const app = loadApp({ fetchImpl: server });

  const result = await app.context.syncToCloud();

  assert.equal(result.status, 200);
  assert.deepEqual(server.rootPutAttempts().map((a) => a.status), [412, 200]);
  assert.deepEqual(server.root().futureFeatureV2, FUTURE_KEY,
    'ключ другого устройства стёрт повторным PUT после 412');
});

test('пустой корень после свежего GET не воскрешает старый неизвестный ключ', async () => {
  const root = rootSnapshot(diaryTree());
  root.futureFeatureV2 = FUTURE_KEY;
  const server = makeRootServer(root);
  const app = loadApp({ fetchImpl: server });
  await app.context.syncToCloud();

  server.setRoot(null);
  app.run('lastBackupAt = null');
  await app.context.syncToCloud();

  const body = server.successfulRootPuts().at(-1);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'futureFeatureV2'), false,
    'удалённый с сервера ключ воскрешён из старой копии');
});
