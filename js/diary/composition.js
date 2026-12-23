/* Композиция браузерного дневника (ТЗ §7, §9): Auth → RTDB REST → IndexedDB
   → сервис. Токены получает Auth-адаптер и не отдаёт доменному коду; ключ ИИ
   читается только локальным keyStore и уходит лишь в заголовок провайдера. */

import { fail, ok, sanitizeMessage } from './errors.js';
import { newId } from './ids.js';
import { createFirebaseRepository } from './firebase-repository.js';
import { createDiaryService } from './index.js';
import { createDiaryStore, DB_NAME } from './indexeddb-store.js';
import { FIREBASE_ROOT_URL } from '../sync/core.js';

export const DIARY_JOURNAL_KEY_PREFIX = 'youplanner.diary.journalId';
export const DIARY_DEVICE_KEY = 'youplanner.diary.deviceId';
export const ASSISTANT_API_KEY = 'youplanner.api_key';

const DEFAULT_ENDPOINT = 'https://api.neuraldeep.ru/v1/chat/completions';
const DEFAULT_MODEL = 'qwen3.6-35b-a3b';
const RTDB_TIMEOUT_MS = 20000;
const PROVIDER_TIMEOUT_MS = 60000;

function isHeaderSafeKey(value) {
  if (typeof value !== 'string') return false;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 255) return false;
  }
  return true;
}

function transportFailure(code, message) {
  return { ok: false, error: { code, message } };
}

function trimBase(url) {
  return String(url || '').replace(/\/+$/, '');
}

/**
 * Минимальный RTDB REST-транспорт стабильного проекта. Firebase ID token
 * передаётся легаси-параметром ?auth= (Bearer RTDB отвергает), как в sync.js.
 * Create — PUT; при отказе занятость слота отличается чтением того же пути.
 */
export function createFirebaseRestTransport({
  fetchImpl = globalThis.fetch,
  databaseUrl = FIREBASE_ROOT_URL,
  getToken,
  timeoutMs = RTDB_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createFirebaseRestTransport: нужен fetch');
  }

  async function requestUrl(path) {
    const base = `${trimBase(databaseUrl)}/${String(path).replace(/^\/+/, '')}.json`;
    let token = null;
    if (typeof getToken === 'function') {
      try {
        token = await getToken();
      } catch (error) {
        token = null;
      }
    }
    if (typeof token !== 'string' || !token) return base;
    return `${base}${base.includes('?') ? '&' : '?'}auth=${encodeURIComponent(token)}`;
  }

  async function call(method, path, body) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    const timer = controller
      ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
      : null;
    // №32 (аудит 2026-12-16): заголовок ответа приходит раньше тела — fetch
    // резолвится до чтения тела. Прежний finally снимал таймер на этом шаге,
    // и оборвавшийся поток держал операцию вечно. Таймер живёт до конца
    // обработки ответа; снятие делегировано операциям (releaseTimer в
    // finally get/create). Здесь в finally НЕ чистим — иначе обнулим счётчик.
    function releaseTimer() {
      if (timer) clearTimeout(timer);
    }
    try {
      const url = await requestUrl(path);
      const response = await fetchImpl(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      return { response, timedOut: () => timedOut, releaseTimer };
    } catch (error) {
      releaseTimer();
      if (timedOut || (error && (error.name === 'TimeoutError' || error.name === 'AbortError'))) {
        return transportFailure('TIMEOUT', 'Сервер не ответил вовремя');
      }
      return transportFailure('OFFLINE', 'Нет связи с сервером');
    }
  }

  // Тело ответа под контролем того же таймера: abort() обрывает чтение, если
  // дедлайн прошёл во время readBody. Фолбэк на .json() — для тестовых
  // ответов без text(). При битом теле бросаем наружу, чтобы get/create
  // отрапортовали INVALID_RESPONSE вместо молчаливого null.
  async function readOperationText(result) {
    const { response } = result;
    if (typeof response.text === 'function') return await response.text();
    if (typeof response.json === 'function') {
      return JSON.stringify(await response.json());
    }
    return null;
  }

  function parseJson(text) {
    if (text === null || text === undefined) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      return undefined;
    }
  }

  const transport = {
    async get(path) {
      const result = await call('GET', path);
      if (result.ok === false) return result;
      try {
        const { response } = result;
        if (response.status === 401 || response.status === 403) {
          return transportFailure('PERMISSION_DENIED', 'Нет доступа к дневнику');
        }
        if (response.status >= 500 || response.status === 429) {
          return transportFailure('UNKNOWN', 'Сервер временно недоступен');
        }
        if (!response.ok) {
          return transportFailure('UNKNOWN', `Сервер ответил ${response.status}`);
        }
        // Тело читаем под тем же таймером, что и заголовок (№32): ответ
        // «пришёл», но поток не закончился — это TIMEOUT, а не вечное ожидание.
        if (result.timedOut()) {
          return transportFailure('TIMEOUT', 'Сервер не ответил вовремя');
        }
        let text;
        try {
          text = await readOperationText(result);
        } catch (error) {
          // Тело оборвал дедлайн → это TIMEOUT; битый JSON при живом таймере →
          // INVALID_RESPONSE. Порядок проверок важен: abort бросает исключение,
          // и без флага мы бы спутали обрыв с повреждённым телом.
          if (result.timedOut()) {
            return transportFailure('TIMEOUT', 'Сервер не ответил вовремя');
          }
          if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
            return transportFailure('TIMEOUT', 'Сервер не ответил вовремя');
          }
          return fail('INVALID_RESPONSE', 'Сервер вернул повреждённый ответ',
            { reason: 'json-parse' }, true);
        } finally {
          result.releaseTimer();
        }
        if (result.timedOut()) {
          return transportFailure('TIMEOUT', 'Сервер не ответил вовремя');
        }
        const value = parseJson(text);
        if (value === undefined) {
          return fail('INVALID_RESPONSE', 'Сервер вернул повреждённый ответ',
            { reason: 'json-parse' }, true);
        }
        return { ok: true, value };
      } finally {
        result.releaseTimer();
      }
    },

    async create(path, value) {
      const result = await call('PUT', path, value);
      if (result.ok === false) return result;
      try {
        const { response } = result;
        if (response.status === 401 || response.status === 403) {
          // Rules разрешают только create отсутствующего листа. Отказ на занятом
          // слоте и на чужой uid выглядят одинаково — различаем контрольным GET.
          const current = await transport.get(path);
          if (current.ok && current.value !== null && current.value !== undefined) {
            return transportFailure('CONFLICT', 'Слот уже занят');
          }
          return transportFailure('PERMISSION_DENIED', 'Нет доступа к дневнику');
        }
        if (response.status >= 500 || response.status === 429) {
          return transportFailure('UNKNOWN', 'Сервер временно недоступен');
        }
        if (!response.ok) {
          return transportFailure('UNKNOWN', `Сервер ответил ${response.status}`);
        }
        if (result.timedOut()) {
          return transportFailure('TIMEOUT', 'Сервер не ответил вовремя');
        }
        let text;
        try {
          text = await readOperationText(result);
        } catch (error) {
          // Тело оборвал дедлайн → это TIMEOUT; битый JSON при живом таймере —
          // INVALID_RESPONSE. Без проверки флага обрыв спутался бы с битым телом.
          if (result.timedOut()) {
            return transportFailure('TIMEOUT', 'Сервер не ответил вовремя');
          }
          if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
            return transportFailure('TIMEOUT', 'Сервер не ответил вовремя');
          }
          return fail('INVALID_RESPONSE', 'Сервер вернул повреждённый ответ',
            { reason: 'json-parse' }, true);
        } finally {
          result.releaseTimer();
        }
        if (result.timedOut()) {
          return transportFailure('TIMEOUT', 'Сервер не ответил вовремя');
        }
        // Пустое тело RTDB при успешном create — нормальный ответ (null).
        // Битый JSON — INVALID_RESPONSE: молча вернуть введённое значение
        // нельзя, оно могло не примениться.
        const body = parseJson(text);
        if (body === undefined) {
          return fail('INVALID_RESPONSE', 'Сервер вернул повреждённый ответ',
            { reason: 'json-parse' }, true);
        }
        return { ok: true, value: body === null ? value : body };
      } finally {
        result.releaseTimer();
      }
    },
  };
  return transport;
}

/** Локальный ключ ИИ: только этот origin, не входит в экспорт/Firebase. */
export function createLocalKeyStore({
  storage = globalThis.localStorage,
  key = ASSISTANT_API_KEY,
} = {}) {
  return {
    async getKey() {
      if (!storage || typeof storage.getItem !== 'function') return null;
      try {
        const value = storage.getItem(key);
        if (typeof value !== 'string' || value.trim().length === 0) return null;
        return value;
      } catch (error) {
        return null;
      }
    },
    async setKey(value) {
      if (!storage || typeof storage.setItem !== 'function') return false;
      try {
        storage.setItem(key, String(value));
        return storage.getItem(key) === String(value);
      } catch (error) {
        return false;
      }
    },
    async clear() {
      if (!storage || typeof storage.removeItem !== 'function') return false;
      try {
        storage.removeItem(key);
        return true;
      } catch (error) {
        return false;
      }
    },
  };
}

/**
 * OpenAI-совместимый адаптер существующего провайдера. Ключ идёт только в
 * Authorization; тело запроса и тексты ошибок его не содержат.
 */
export function createAnalysisProvider({
  fetchImpl = globalThis.fetch,
  endpoint = DEFAULT_ENDPOINT,
  model = DEFAULT_MODEL,
  timeoutMs = PROVIDER_TIMEOUT_MS,
} = {}) {
  return {
    model,
    async complete({ messages, apiKey, model: requestedModel, signal } = {}) {
      if (typeof fetchImpl !== 'function') {
        return fail('PROVIDER_BROWSER_UNAVAILABLE', 'Нет браузерного fetch', {}, false);
      }
      if (typeof apiKey !== 'string' || apiKey.trim().length === 0
        || !isHeaderSafeKey(apiKey)) {
        return fail('PROVIDER_KEY_MISSING', 'Ключ ИИ не настроен', { path: 'key' }, false);
      }
      if (signal && signal.aborted) {
        return fail('PROVIDER_CANCELLED', 'Запрос анализа отменён', {}, false);
      }

      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let timedOut = false;
      const timer = controller
        ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
        : null;
      const abortExternal = () => controller && controller.abort();
      if (controller && signal) signal.addEventListener('abort', abortExternal, { once: true });

      try {
        const body = {
          model: requestedModel || model,
          messages,
        };
        let response;
        try {
          response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            ...(controller ? { signal: controller.signal } : {}),
          });
        } catch (error) {
          if (signal && signal.aborted) {
            return fail('PROVIDER_CANCELLED', 'Запрос анализа отменён', {}, false);
          }
          if (timedOut || (error && error.name === 'TimeoutError')) {
            return fail('PROVIDER_TIMEOUT', 'Провайдер не ответил вовремя', {}, true);
          }
          if (error && error.name === 'TypeError') {
            return fail('PROVIDER_BROWSER_UNAVAILABLE',
              'Браузер не смог обратиться к провайдеру (сеть или CORS)', {}, false);
          }
          return fail('PROVIDER_UNAVAILABLE', 'Провайдер ИИ недоступен', {}, true);
        }

        if (response.status === 401 || response.status === 403) {
          return fail('PROVIDER_AUTH', 'Ключ ИИ не принят провайдером', {}, false);
        }
        if (response.status === 429) {
          return fail('PROVIDER_RATE_LIMIT', 'Провайдер ограничил число запросов', {}, true);
        }
        if (!response.ok) {
          return fail('PROVIDER_UNAVAILABLE', 'Провайдер ИИ вернул ошибку', {
            status: response.status,
          }, true);
        }

        let data;
        try {
          data = await response.json();
        } catch (error) {
          return fail('PROVIDER_UNAVAILABLE', 'Провайдер вернул не JSON', {}, true);
        }
        const text = data && data.choices && data.choices[0]
          && data.choices[0].message && data.choices[0].message.content;
        if (typeof text !== 'string') {
          return fail('PROVIDER_UNAVAILABLE', 'Провайдер вернул пустой ответ', {}, true);
        }
        return ok({ text, model: requestedModel || model });
      } finally {
        if (timer) clearTimeout(timer);
        if (controller && signal) signal.removeEventListener('abort', abortExternal);
      }
    },
  };
}

async function browserAuthAdapter() {
  const module = await import('../data/firebase-auth.js');
  return {
    async getUid() {
      const owner = module.getOwnerAccount();
      return owner && typeof owner.uid === 'string' && owner.uid ? owner.uid : null;
    },
    getToken: () => module.getAuthToken(),
  };
}

async function resolveAuthUid(auth) {
  if (!auth || typeof auth.getUid !== 'function') {
    return fail('AUTH_REQUIRED', 'Нужен Auth-адаптер владельца');
  }
  try {
    const uid = await auth.getUid();
    if (typeof uid !== 'string' || !uid) {
      return fail('AUTH_REQUIRED', 'Нет авторизованного uid');
    }
    return ok(uid);
  } catch (error) {
    return fail('AUTH_REQUIRED', sanitizeMessage(error && error.message));
  }
}

function rememberId({ storage, key, value }) {
  if (!storage || typeof storage.setItem !== 'function') return ok(value);
  try {
    storage.setItem(key, value);
    if (storage.getItem(key) !== value) {
      return fail('STORAGE_FULL', 'Не удалось сохранить идентификатор дневника', {
        path: key,
      });
    }
  } catch (error) {
    return fail('STORAGE_FULL', 'Не удалось сохранить идентификатор дневника', {
      path: key,
    });
  }
  return ok(value);
}

async function stableId({ storage, key, prefix, explicit, crypto, findExisting }) {
  if (typeof explicit === 'string' && explicit) return ok(explicit);
  if (storage && typeof storage.getItem === 'function') {
    let existing = null;
    try {
      existing = storage.getItem(key);
    } catch (error) {
      existing = null;
    }
    if (typeof existing === 'string' && existing) return ok(existing);
  }
  // До генерации нового id ищем уже существующий на сервере: чистый браузер
  // не должен создавать второй журнал и терять старую историю.
  if (typeof findExisting === 'function') {
    let found = null;
    try {
      found = await findExisting();
    } catch (error) {
      return fail('ONLINE_REQUIRED', 'Не удалось проверить существующие журналы', {
        reason: 'list-journals',
      }, true);
    }
    // Ошибка сервера — не «журналов нет»: новый id здесь означал бы потерю
    // видимости старой истории. Генерируем id только после успешного пустого
    // ответа; строку поддерживаем для простых тестовых findExisting.
    if (found && found.ok === false) return found;
    const value = found && found.ok === true ? found.value : found;
    if (typeof value === 'string' && value) return rememberId({ storage, key, value });
  }
  const generated = newId(prefix, crypto);
  return rememberId({ storage, key, value: generated });
}

/**
 * Собирает браузерный сервис дневника. Все внешние зависимости можно
 * подменить в тестах; без подмены Auth берётся из js/data/firebase-auth.js.
 */
export async function createDiaryComposition({
  indexedDB = globalThis.indexedDB,
  storage = globalThis.localStorage,
  fetchImpl = globalThis.fetch,
  auth,
  clock = { now: () => Date.now() },
  journalId,
  deviceId,
  dbName = DB_NAME,
  databaseUrl = FIREBASE_ROOT_URL,
  transport,
  provider,
  keyStore,
  model,
  apiEndpoint,
  crypto,
} = {}) {
  try {
    const resolvedAuth = auth || await browserAuthAdapter();
    const uidResult = await resolveAuthUid(resolvedAuth);
    if (!uidResult.ok) return uidResult;
    const uid = uidResult.value;

    const restTransport = transport || createFirebaseRestTransport({
      fetchImpl,
      databaseUrl,
      getToken: typeof resolvedAuth.getToken === 'function'
        ? () => resolvedAuth.getToken()
        : undefined,
    });
    const repository = createFirebaseRepository({ transport: restTransport });

    const journal = await stableId({
      storage,
      key: `${DIARY_JOURNAL_KEY_PREFIX}.${uid}`,
      prefix: 'journal',
      explicit: journalId,
      crypto,
      findExisting: async () => {
        const listed = await repository.listJournals({ uid });
        if (!listed.ok) return listed;
        return ok(listed.value.length ? listed.value[0] : null);
      },
    });
    if (!journal.ok) return journal;

    const device = await stableId({
      storage,
      key: DIARY_DEVICE_KEY,
      prefix: 'device',
      explicit: deviceId,
      crypto,
    });
    if (!device.ok) return device;

    if (!indexedDB) {
      return fail('INVALID_DATA', 'IndexedDB недоступен в этом окружении');
    }

    const store = createDiaryStore({ indexedDB, name: dbName, clock });
    const opened = await store.open();
    if (!opened.ok) return opened;

    const resolvedKeyStore = keyStore || createLocalKeyStore({ storage });
    const analysisProvider = provider || createAnalysisProvider({
      fetchImpl,
      endpoint: apiEndpoint,
      model,
    });

    const service = createDiaryService({
      auth: resolvedAuth,
      repository,
      store,
      clock,
      journalId: journal.value,
      deviceId: device.value,
      crypto,
      analysisProvider,
      keyStore: resolvedKeyStore,
    });

    return ok({
      service,
      store,
      repository,
      auth: resolvedAuth,
      keyStore: resolvedKeyStore,
      provider: analysisProvider,
      clock,
      journalId: journal.value,
      deviceId: device.value,
      uid,
    });
  } catch (error) {
    return fail('INVALID_DATA', sanitizeMessage(error && error.message));
  }
}
