import { bus } from '../core/bus.js';
import { loadArchive } from '../data/archive.js';
import { loadFast } from '../data/fast.js';
import { DEFAULT_HABITS, defaultHabit, loadHabits, loadTombstones, pruneResolvedTombstones, saveHabits } from '../data/habits.js';
import { normalizeHabitArchive } from '../data/habit-archive.js';
import { markMigration, migratePressHabit } from '../data/migrations.js';
import { loadPrayer } from '../data/prayer.js';
import { QAZA_STORAGE_KEY, loadQaza, loadQazaLog, qazaClearBroken, qazaKeyBroken, recomputeQazaH6, replayQazaMarks } from '../data/qaza.js';
import { loadRecords, recordsClearBroken, recordsKeyBroken } from '../data/records.js';
import { loadSchedule } from '../data/schedule.js';
import { loadSleep } from '../data/sleep.js';
import {
  STORAGE_KEYS, loadPlannerEnvelope,
  savePlannerEnvelope, sectionWrittenTs,
} from '../data/storage.js';
import { MATRIX_STORAGE_KEY, plannerOwnerUid } from '../data/matrix.js';
import { safeSetItem } from '../core/storage.js';
import { timeoutGuard } from '../core/dom.js';
// Ядро sync-слоя: константы Firebase, флаги состояния и валидаторы снимка
// (слито из data/sync.js, sync/state.js и sync/validators.js, этап Y2)
import { BACKUP_ETAG_KEY, BACKUP_LIMIT, BACKUP_MIN_INTERVAL_MS, FIREBASE_BACKUPS_URL, FIREBASE_PLANNER_URL, FIREBASE_URL, SYNC_DEBOUNCE_MS, SYNC_TS_KEY, clearSyncPending, hasData, hasSyncPending, loadBackupEtag, saveNormalized, setSyncing, syncTs, syncing, validCloudQaza, validCloudRecords } from './core.js';
import { mergeRecordsByDay, normalizePlannerV1, sectionTsOf, unwrapSection } from './merge.js';
import { refreshAuthToken, getAuthToken, hasSessionRefreshToken } from '../data/firebase-auth.js';
// Движки применения (АДР 2026-11-08): путь снимка и путь гонки вынесены
// из этого файла; здесь — транспорт, гейты новизны и состояние обменов.
import { applyCloudData, planPlannerApply, plannerNodeUnsupported, writeStaged } from './apply-engine.js';
import { applyMergedFromCloud } from './merge-engine.js';
import { filterTombstonedHabits } from './sections.js';
// Публичный API сохраняется: planPlannerApply импортирует data/backup.js,
// applyCloudData достают тесты и песочницы.
export { applyCloudData, planPlannerApply };
// sync.js раньше сам держал флаг syncing (export let); после переноса в core.js
// он живёт там, но публичный экспорт модуля должен сохранить прежний контракт.
export { syncing };
export let syncTimer = null;
// Сетевой таймаут обменов. Без него зависшее соединение (сеть отдаёт TCP,
// но не отвечает) держит syncExchange открытым вечно: правки встают в
// очередь и не уезжают, пока страница не перезагружена. Сам гард — общий
// для сети проекта (Safari < 15.4 без AbortSignal.timeout и песочницы без
// Abort API учтены там): js/core/dom.js, timeoutGuard.
const SYNC_TIMEOUT_MS = 20000;
// Последний отказ по правам: 0 — его не было, иначе 401 или 403. Ставится в
// fetchWithTimeout и снимается любым успешным ответом, чтобы «доступ
// запрещён» не висел после первого же удачного обмена. Нужен наружу (js/app.js)
// вот зачем: при пине правил на auth.uid отказ и «нет сети» — разные diagnosis,
// а путаница стоит владельцу вечера, проведённого в поисках соединения.
export let deniedStatus = 0;
// fetch с таймаутом: таймер снимается, как только запрос завершился любым
// исходом (успех, ошибка, прерывание). Сам таймаут по-прежнему прерывает
// зависший запрос.
//
// Токен аутентификации (js/data/firebase-auth.js) добывается здесь, в
// единственной обёртке: правила базы закрывают все узлы сразу, и вызывающим
// про аутентификацию знать не нужно. Токена нет (нет ключа, нет входа
// владельца, офлайн, пауза после неудачи) — запрос идёт без заголовка, и
// опубликованные правила ответят отказом: приложение продолжит работать на
// локальных данных, а наружу уйдёт sync:denied, чтобы человек увидел причину.
// getAuthToken() не бросает и при неудаче не выходит в сеть до конца своей
// 5-минутной паузы, так что вызов здесь дешёвый.
//
// Токен ходит легаси-параметром ?auth=<idToken> в URL. Возврат с Bearer
// (эпик-3, «аудит секретов»): живая проверка 2026-11-07 показала, что RTDB
// REST отвечает 401 «Unauthorized request.» на Authorization: Bearer с
// Firebase ID-токеном при ЛЮБОЙ его свежести (валидный токен подтверждался
// успешным securetoken-обменом), а принимает ID-токен только параметром
// ?auth= — заголовок Bearer он резервирует для OAuth2 access-токенов.
// Компромисс осознанный: ?auth= оседает в логах серверов, компенсация —
// App Check (список «Предложено»).
//
// Ответ 401 «токен просрочен» (INVALID_ID_TOKEN и родня) — не отказ правил,
// а протухший id-токен: часы устройства врут или страница спала дольше часа.
// Такой ответ лечится здесь же: refreshAuthToken() меняет refresh-токен
// на свежую пару, и ИСХОДНЫЙ запрос повторяется один раз с новым токеном.
// «Permission denied» (правила не пускают) и повторный 401 после refresh
// обновлением не лечатся — это уже честный sync:denied.
// Обёртка ответа: гард снимается только ПОСЛЕ чтения тела — иначе финал
// fetch (заголовки) разжимал бы таймер раньше, чем ответ дочитан, и №46
// возвращался бы. Тонкая обёртка вокруг исходного объекта; песочницы без
// Abort API идут по ветке «нет сигнала» в timeoutGuard — вырождаются как есть.
// Гард гасится ровно один раз, исход чтения уходит вызывающему БЕЗ ИЗМЕНЕНИЙ:
// отклонение оригинала не переносится на производную цепочку (иначе
// синхронный тест с catch внутри saw бы получил второй unhandledRejection).
function wrapReadMethods(response, guard) {
  let cancelled = false;
  function settle() {
    if (cancelled) return;
    cancelled = true;
    guard.cancel();
  }
  let wrapped = false;
  // text(): у реального Response есть, у мок-объектов часто нет.
  if (typeof response.text === 'function') {
    const origText = response.text.bind(response);
    response.text = () => {
      const p = origText();
      // Оба обработчика возвращают undefined → производная всегда fulfill'ится,
      // исход p достаётся только оригиналу.
      p.then(settle, settle);
      return p;
    };
    wrapped = true;
  }
  // json(): у реального Response есть, у мок-объектов (ответ 412 без тела)
  // может отсутствовать — тогда не трогаем.
  if (typeof response.json === 'function') {
    const origJson = response.json.bind(response);
    response.json = () => {
      const p = origJson();
      p.then(settle, settle);
      return p;
    };
    wrapped = true;
  }
  // Читать нечего (заглушка без text/json) — снимаем гард сразу.
  if (!wrapped) settle();
}

function authedFetch(url, options, token) {
  const guard = timeoutGuard(SYNC_TIMEOUT_MS);
  let requestUrl = url;
  if (token) {
    requestUrl = url + (url.indexOf('?') === -1 ? '?' : '&') +
      'auth=' + encodeURIComponent(token);
  }
  return fetch(requestUrl, Object.assign({}, options, { signal: guard.signal }))
    .then((res) => {
      // Сигнала нет (песочница без Abort API) — снимать нечего.
      if (!guard.signal) return res;
      // Тела нет (204/205/304) — читать нечего, снимаем сразу.
      if ([204, 205, 304].includes(res.status)) {
        guard.cancel();
        return res;
      }
      wrapReadMethods(res, guard);
      return res;
    }, (error) => {
      // Fetch упёрся (DNS, обрыв до заголовков) — гард больше не нужен.
      guard.cancel();
      throw error;
    });
}

// Протух ли токен по этому ответу. Тело читается СКЛОНА текстом (не json()):
// RTDB REST пишет 401 и JSON'ом ({"error": "строка"}), и текстом — прокси и
// нестандартные обёртки вообще отвечают без JSON, и прежняя попытка
// probe.json() кидала на них исключение, ответ навсегда оставался «обычным
// отказом», и лечение токеном не запускалось (баг владельца 2026-11-07).
// Разбор: JSON с полем error — сверяем сообщение со списком протухших;
// нечитаемое/не-JSON непустое тело — кандидат на протухший токен (отказ
// правил «Permission denied» ходит строго JSON'ом и сюда не попадает);
// пустое тело — обычный отказ. В песочницах без Response.clone тело
// читается напрямую — тела не-ok ответов вызывающие всё равно не читают.
async function isExpiredTokenResponse(response) {
  if (!response || response.status !== 401) return false;
  let raw = '';
  try {
    const probe = typeof response.clone === 'function' ? response.clone() : response;
    raw = await probe.text();
  } catch (e) {
    return false;
  }
  if (!raw) return false;
  let message = raw;
  try {
    const body = JSON.parse(raw);
    const error = body && body.error;
    if (error === undefined || error === null) return false;
    message = typeof error === 'string' ? error : (error && error.message) || '';
  } catch (e) {
    return true; // не-JSON непустое тело — кандидат на протухший токен
  }
  return /INVALID_ID_TOKEN|TOKEN_EXPIRED|EXPIRED|INVALID_AUTH_TOKEN/i.test(message);
}

// Книга отказов по правам — только на ПОСЛЕДНЕМ ответе запроса: если 401
// вылечился обновлением токена и повтор удался, наружу не уходит ни
// sync:denied, ни deniedStatus.
//
// 401/403 — это не «нет связи», а «нас сюда не пускают»: правила базы
// привязаны к auth.uid владельца, и устройство без входа (или с потерянной
// сессией) получит отказ всегда. Без сигнала снаружи это выглядело бы
// вечной сетевой ошибкой, поэтому событие ставится здесь, в единственной
// обёртке: его видят и GET, и PUT, и бэкапы. 5xx сюда не входит — совет
// «проверьте вход» при сбое сервера значил бы соврать.
function noteDenied(response) {
  if (response.status === 401 || response.status === 403) {
    deniedStatus = response.status;
    bus.emit('sync:denied', { status: response.status });
  } else if (response.ok) {
    deniedStatus = 0;
  }
}

async function fetchWithTimeout(url, options) {
  const token = await getAuthToken();
  const response = await authedFetch(url, options, token);

  // 401 лечится токеном в двух случаях. (а) Ходили С токеном, и тело говорит
  // «протух» — классика. (б) Ходили БЕЗ токена: getAuthToken() вернул null
  // из паузы после разового сбоя добычи (запрос уехал без ?auth=, сервер
  // ответил 401), а refresh-токен в хранилище жив — владелец при этом
  // авторизован, и молча отказываться от лечения нельзя (баг владельца
  // 2026-11-07: настройки показывают email/UID, синк ловит 401). Обмен при
  // успехе снимает паузу сам (exchangeRefreshToken: authPausedUntil = 0).
  // Повтор оплачивается только новым токеном: refresh не удался (мёртвый
  // refresh-токен, нет сети) — наружу уходит первый ответ как есть, а при
  // 4xx-отказе обмена firebase-auth сам разлогинит и сообщит событием.
  // Ровно один повтор: ответ повтора дальше не проверяется — иначе упорный
  // 401 зациклил бы refresh.
  const recoverable = response.status === 401 &&
    (token ? await isExpiredTokenResponse(response) : hasSessionRefreshToken());
  if (recoverable) {
    const freshToken = await refreshAuthToken();
    if (freshToken) {
      const retried = await authedFetch(url, options, freshToken);
      noteDenied(retried);
      return retried;
    }
  }
  noteDenied(response);
  return response;
}
// Первая сверка с сервером пройдена. До неё отправлять нельзя: локальное
// состояние ещё не сверено с серверным, и PUT затёр бы на сервере чужие
// данные. Гонка настоящая: loadQaza() при чтении зовёт saveQaza(), то есть
// на каждом старте ставит отправку, а ответа сервера при медленной сети
// ещё нет — отправка уходила вперёд ответа и затирала чужой снимок.
export let cloudReady = false;
// Сервер ответил на сверку. Отдельно от cloudReady: тот взводится и при
// недоступном сервере, а пустая таблица должна отличать «не загрузили»
// от «человек всё удалил» (§13).
export let cloudReachable = false;
// Чей снимок применяем. Чистое правило без чтения глобального состояния:
// серверный снимок должен быть строго новее и не спорить с правкой, которой
// сервер ещё не видел (pending). Ранние возвраты вместо вложенных условий.
export function serverSnapshotWins(serverTs, localTs, pending) {
  const server = Number(serverTs) || 0;
  const local = Number(localTs) || 0;

  if (!server) return false;          // метки нет — не новее
  if (server <= local) return false;
  if (pending) return false;          // правка ещё не ушла наверх
  return true;
}

// Уступает ли локальное состояние серверному снимку. Правило одно на все
// сверки: снимок должен быть новее и не спорить с правкой, которой сервер
// ещё не видел. Второе условие закрывает гонку первых секунд: правка, сделанная
// во время незавершённой сверки, уходит наверх (init после сверки зовёт
// syncToCloud), а пришедший снимок её уже не трогает — иначе правка пропала бы,
// не дойдя до сервера. Другое устройство получит её при следующей сверке.
export function cloudSnapshotWins(serverTs) {
  return serverSnapshotWins(serverTs, syncTs(), false);
}
// Снимок отвергнут, но привычек у нас нет вовсе — берём серверный список,
// иначе пустой уехал бы наверх и стёр серверный. Исключение — привычки под
// надгробиями: пустой список при живых метках значит «здесь их удалили, а
// отправка ещё не ушла», и адопция отменила бы удаление молча, а
// pruneResolvedTombstones стёр бы его след — следующая отправка опубликовала
// бы «воскрешённый» список навсегда. То же правило, что у слияния
// (mergeHabitsById): привычка с настоящим надгробием не привозится.
function adoptServerHabitsIfLocalEmpty(data) {
  if (!Array.isArray(data.habits) || !hasData(data.habits)) return;
  if (hasData(loadHabits())) return;
  const tombstones = loadTombstones();
  // Мусорная метка (не число) не блокирует: блокирует только настоящая —
  // общий предикат с путём снимка (sections.js, filterTombstonedHabits)
  const habits = filterTombstonedHabits(data.habits, tombstones).map(normalizeHabitArchive);
  if (!hasData(habits)) return;
  // safeSetItem, как во всём sync-слое: сырой setItem при исчерпанной квоте
  // бросал в catch syncFromCloud — сервер помечался недоступным (он ведь
  // ответил), и settleHabitsAfterSync сеял офлайн-дефолты поверх непринятого
  // серверного списка. false — запись не прошла: выходим, не трогая
  // reachable и не отрывая надгробия; storage:error safeSetItem эмитит сам
  if (!safeSetItem(STORAGE_KEYS.habits, JSON.stringify(habits))) return;
  // Привычки вернулись в список — их надгробия (если чудом остались)
  // больше не нужны: висящая метка блокировала бы привоз этой привычки
  // на других устройствах. Надгробия непривезённых — след ещё не виденных
  // сервером удалений — остаются.
  pruneResolvedTombstones(habits);
  // Список только что сменился, а DOM остался прежним: обновление
  // состояния и перерисовку делает подписчик sync:applied (§11v)
  bus.emit('sync:applied');
}
// Забирает данные с сервера. Промис разрешается true, если на сервере пусто —
// тогда init отправляет наверх локальную копию.
// Ошибки сети глотаем: приложение работает на локальных данных.
export async function syncFromCloud() {
  try {
    // X-Firebase-ETag и на чтениях при сверке: метка позволяет следующему
    // обмену идти условно, а не вслепую. Чтение идёт через fetchCloudNode,
    // чтобы модуль запомнил снимок для будущего PUT даже при throttle бэкапа.
    const data = await fetchCloudNode();

    cloudReachable = true;
    if (!data || typeof data !== 'object') {
      return { reachable: true, serverEmpty: true };
    }

    // Состояние планировщика применяется из выделенного корня независимо от
    // «новизны» корневого снимка: порядок planner-правок разрешают
    // Lamport-версии, а не метка updatedAt (ТЗ §1.4.1). Если выделенный узел
    // пуст (узнаём из этого же GET — без него вслепую не мигрировать), а в
    // корневом снимке лежит legacy-plannerV1 — переносим его в безопасное
    // место (migratePlannerFromRoot). Ошибка сети на planner-GET не роняет
    // сверку: локальное состояние целое, повтор — при следующей сверке.
    try {
      const plannerNode = await fetchPlannerNode();
      if (plannerNode) applyPlannerNodeFromCloud(plannerNode);
      else await migratePlannerFromRoot(data);
    } catch (e) { /* выделенный узел недоступен — повтор при следующей сверке */ }

    const serverTs = Number(data.updatedAt) || 0;
    if (!cloudSnapshotWins(serverTs)) {
      adoptServerHabitsIfLocalEmpty(data);
      return { reachable: true, serverEmpty: false };
    }

    // false у applyCloudData — строго «хранилище отвергло запись, применение
    // откачено»: снимок не применён, метка не двигалась, но сервер отвечал.
    // Минимальная реакция — та же, что у сетевой ошибки ниже: пометить
    // сервер недоступным, обмен фактического результата не дал (защита
    // серверных привычек в syncBody остаётся честной). reachable в ответе
    // остаётся true: сервер реально отвечал, а reachable:false заставил бы
    // settleHabitsAfterSync сеять офлайн-дефолты поверх рабочих данных.
    // Метка этого GET (она уже в lastCloudEtag) — метка НЕ применённого
    // снимка: PUT по ней разрешён только после успешного слияния (ТЗ V2 B4).
    if (applyCloudData(data, serverTs) === false) {
      cloudReachable = false;
      unmergedCloudVersion = true;
      // applyCloudData уже очистил только надгробия привычек, реально
      // присутствующих в применённом списке.
    }
    return { reachable: true, serverEmpty: false };
  } catch (e) {
    cloudReachable = false;
    return { reachable: false, serverEmpty: false };
  }
}
// Единовременно идёт один обмен. Флаг syncing ниже защищает только
// синхронные участки и не держится во время await fetch: параллельные
// вызовы (debounce-таймер + уход со вкладки + ручная кнопка) конкурировали
// за узел бэкапов GET→PUT, теряя записи истории, и могли записать SYNC_TS
// задним числом. Вызов во время идущего обмена ставится в очередь и
// выполняется сразу после его конца: правка, случившаяся уже после
// сериализации тела PUT, доедет повторным обменом, а не будет ждать
// следующей правки.
export let syncExchange = null;
export let syncQueued = false;
export function syncToCloud() {
  if (syncExchange) {
    syncQueued = true;
    return syncExchange;
  }
  async function run() {
    try {
      return await syncToCloudNow();
    } finally {
      syncExchange = null;
      if (syncQueued) {
        syncQueued = false;
        syncToCloud();
      }
    }
  }
  syncExchange = run();
  return syncExchange;
}

// ── Фоновый дожим после неудачного обмена ───────────────────────────────────
// Два устройства могут спорить за узел долго: сервер всё время отвечает 412,
// клиент делает ровно PLANNER_CAS_ATTEMPTS попыток за один обмен и сдаётся.
// Следующая попытка раньше была только по правке человека (scheduleSync) или
// перезагрузке страницы — конфликт мог висеть часами при живом устройстве B.
// Сетевой сбой тоже не ретраился: правка оставалась в outbox до следующего
// действия человека, window 'online' в этом файле никто не слушал.
//
// Решение — модульный фоновый retry с экспоненциальным backoff. Константу
// PLANNER_CAS_ATTEMPTS не увеличиваем: упорный 412 за один обмен всё равно
// надо перечитывать и сливать, а не долбить сервер лишними PUT. Фоновый
// дожим повторяет ВЕСЬ обмен через syncToCloud() (очередь syncExchange,
// single-flight), а не отдельный PUT в обход сериализации.
//
// База 1000 мс: достаточно, чтобы не молотить сервер при живом конфликте
// (у другого устройства есть время закончить свой обмен) и не заставлять
// человека ждать следующей правки. Потолок 30000 мс: при долгом офлайне
// повторы редкие, но ещё не минуты тишины — вернувшийся к приложению
// не должен обнаружить данные, уехавшие только после его следующего тапа.
const CAS_RETRY_BASE_MS = 1000;
const CAS_RETRY_MAX_MS = 30000;
// База может быть переопределена тестом (быстрый прогон без секундного
// ожидания). Продакшн-код базу не трогает.
let casRetryBaseMs = CAS_RETRY_BASE_MS;
// Таймер и текущая пауза — наружу для тестов, в стиле syncTimer/syncExchange:
// из песочницы читаются через run('casRetryTimer') / run('casRetryDelay').
export let casRetryTimer = null;
export let casRetryDelay = casRetryBaseMs;
// Следующий исход syncToCloudNow — исход фонового дожима, а не человеческого
// обмена: только такой провал раздвигает паузу сразу, даже если таймер уже
// погашен самим выстрелом.
let casRetryFromBackground = false;

// «Последний прочитанный серверный снимок ещё НЕ сохранён в хранилище»
// (ТЗ V2 B4, контракт 0.5 §6.5). Ставится, когда хранилище отвергло запись
// слияния (syncFromCloud, пре-PUT слияние, ветка 412): fetchCloudNode к этому
// моменту уже обновил lastCloudEtag, и PUT по текущему хранилищу уехал бы
// СТАРЫМ телом с НОВОЙ If-Match — затёр бы сервер устаревшим снимком и
// отрапортовал бы об успехе. Снимается гейтом в syncToCloudNow: успешным
// слиянием свежепрочитанного снимка (или обнаружением пустого узла — затирать
// нечего); пока снимок не сохранён, PUT не начинается. Транспортная метка
// остаётся наблюдаемой, но базой применённого снимка не объявляется.
let unmergedCloudVersion = false;

// Тестам: ускорить первый ретрай, не через глобальные переменные и не через
// подмену тестируемого модуля. Возвращает прежнюю базу.
export function setCASRetryBaseMs(ms) {
  const previous = casRetryBaseMs;
  if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
    casRetryBaseMs = ms;
    casRetryDelay = ms;
  }
  return previous;
}

function clearCasRetryTimer() {
  if (casRetryTimer) {
    clearTimeout(casRetryTimer);
    casRetryTimer = null;
  }
}

// Успех любого обмена (и возвращение сети) гасит дожим и возвращает паузу
// на базу: данные уехали, дожимать нечего; прошлый провал мог быть именно
// из-за сети, с которой теперь покончено.
function resetCasRetryAfterSuccess() {
  clearCasRetryTimer();
  casRetryDelay = casRetryBaseMs;
  casRetryFromBackground = false;
}

// Не плодить второй таймер: правка во время ожидания, ручная кнопка и сам
// фоновый обмен приходят в одну точку scheduleBackgroundRetry. Пока таймер
// стоит — он один. Перезапуск с удвоенной паузой делает вызывающий
// noteCasExchangeOutcome (сначала погасить, потом взвести новый).
function scheduleBackgroundRetry() {
  if (casRetryTimer) return;
  casRetryTimer = setTimeout(fireCasRetry, casRetryDelay);
  // В Node (тесты) unref не держит процесс: старые тесты, спровоцировавшие
  // неудачный обмен, не должны висеть до конца ретрая. В браузере unref нет —
  // просто пропускаем.
  if (casRetryTimer && typeof casRetryTimer.unref === 'function') {
    casRetryTimer.unref();
  }
}

// Истёк таймер: дожимаем через публичный вход. Прямой syncToCloudNow сломал
// бы инвариант «один обмен одновременно»: здесь может уже идти человеческий
// обмен, и наш вызов обязан встать в очередь (syncQueued), а не пойти
// параллельно. Если обмен уже идёт — не влезаем: он либо заберёт наши данные,
// либо сам взведёт следующий ретрай. Ждём ещё раз с той же паузой.
function fireCasRetry() {
  casRetryTimer = null;
  if (syncExchange) {
    scheduleBackgroundRetry();
    return;
  }
  casRetryFromBackground = true;
  syncToCloud();
}

// Неудача ли ответ одного PUT обмена (корневого или planner-узла).
// Неудачи: throw (сеть), 412 после исчерпания попыток, 5xx. 401/403 — права,
// фоновый шторм не поможет (это sync:denied, а не «нет связи»).
// Прочие 4xx — запрос плохой сам по себе, повтор не лечит.
function casPutFailed(response, threw) {
  if (threw || !response) return true;
  if (response.status === 412) return true;
  if (response.status === 401 || response.status === 403) return false;
  if (!response.ok) return response.status >= 500;
  return false;
}

// Неудача ли обмена сорвавшееся чтение planner-узла (№49): решается теми же
// правилами, что и ответ PUT (casPutFailed). Бросок без статуса — сеть; со
// статусом — отказ сервера (fetchPlannerNode прикладывает его к ошибке).
function plannerReadFailure(error) {
  const status = error && typeof error.status === 'number' ? error.status : null;
  return casPutFailed(status === null ? null : { ok: false, status: status }, status === null);
}

// Исход обмена → взвести или погасить фоновый дожим.
//
// plannerAttempted/plannerResponse — публикация planner-узла того же обмена
// (№49): начатая и не удавшаяся публикация считается неудачей обмена по тем
// же правилам, что корневой PUT; plannerReadFailed — сорвавшееся чтение узла
// перед публикацией. Все результаты сворачиваются в ОДИН исход: пауза
// раздвигается за неудачный обмен, а не за каждый запрос по отдельности.
function noteCasExchangeOutcome(response, threw, plannerAttempted, plannerResponse, plannerReadFailed) {
  const failed = casPutFailed(response, threw) ||
    plannerReadFailed === true ||
    (plannerAttempted === true && casPutFailed(plannerResponse, false));

  if (!failed) {
    resetCasRetryAfterSuccess();
    return;
  }
  // Вторая неудача, пока уже ждём (или провал самого фонового дожима),
  // раздвигает паузу. Первая — пауза остаётся базовой: рост начинается
  // после второй, не раньше.
  if (casRetryFromBackground || casRetryTimer) {
    casRetryDelay = Math.min(casRetryDelay * 2, CAS_RETRY_MAX_MS);
  }
  casRetryFromBackground = false;
  clearCasRetryTimer();
  scheduleBackgroundRetry();
}

// Отправляет локальные данные наверх. Ключ времени пишется ПОСЛЕ успешного
// PUT: если отправка не дошла, локальная копия и в реальности не новее
// серверной, и завышенный таймстамп помешал бы принять следующий снимок.
export async function syncToCloudNow() {
  let finalTs = 0;

  // Сначала копия, потом запись: сбой копирования данные всё равно отправит.
  // Заодно оттуда берётся предыдущий узел — он нужен телу запроса. Копия
  // троттлится (Г2): в пропущенные обмены приходит null — пред-PUT слияния
  // не будет, гонку с чужой записью закрывает 412-ветка условной записи.
  let previous = null;
  try {
    previous = await backupCloudSnapshot();
  } catch (e) {
    previous = null;
  }

  // Гонка бэкапов двух устройств (аудит 2026-10-31): PUT затирает узел
  // целиком, и правки, которые другое устройство записало после нашей
  // последней сверки, гибли бы молча. Пока серверный снимок новее последней
  // сверки, он сливается с локальным состоянием и слияние применяется себе:
  // наверх уходит объединение, а не перезапись (js/sync/merge.js). Равные
  // метки — снимок уже виден локально, слияние не нужно.
  const cloudTs = previous ? Number(previous.updatedAt) || 0 : 0;
  if (previous && cloudTs > syncTs()) {
    // Явный результат слияния (ТЗ V2 B4, контракт 0.5 §6.5): true — свеже-
    // прочитанный снимок сохранён, PUT по его метке допустим; false —
    // хранилище отвергло запись (откат сделан, storage:error эмитит
    // writeStaged): состояние НЕ включает снимок, и PUT по его метке уехал
    // бы СТАРЫМ телом. Флаг ниже обязывает перед любым PUT заново прочитать,
    // слить и сохранить; не вышло — обмен провален честно, без ложного
    // «синхронизировано».
    if (applyMergedFromCloud(previous) === true) {
      unmergedCloudVersion = false;
    } else {
      unmergedCloudVersion = true;
    }
  }

  // Вторая гонка того же обмена (B.2): между первым GET (внутри
  // backupCloudSnapshot) и PUT устройство B может отправить свой снимок.
  // Раньше непосредственно перед PUT делали ещё один GET со слиянием
  // («контрольный GET»), но гонку он не закрывал — между его чтением и
  // записью оставалось своё окно (см. комментарий у fetchCloudNode: «второй
  // GET без CAS» гонку не закрывает). Гонку закрывает условная запись: PUT
  // ниже несёт If-Match по lastCloudEtag первого GET, чужая запись между GET
  // и PUT отвечает 412, и цикл перечитывает сервер, сливает его (слияние
  // в ветке 412 — осознанно: сливать нужно только реально изменившийся
  // сервер) и повторяет PUT уже объединением. Контрольный GET убран (Г1):
  // обмен экономит сетевой круг, а защита сверяется сервером, а не на глаз
  // клиента.

  // Состояние планировщика публикуется в выделенный узел ДО корневого PUT:
  // это единственная копия Матрицы, которой старомодный клиент не владеет,
  // и её выгрузка не должна зависеть от успеха корневого обмена. Публикуется
  // только устройство, у которого есть planner-содержимое или не
  // подтверждённые операции: без этого обмен не платит лишним GET. Свежий
  // GET узла перед публикацией — та же дисциплина B.2, что у корня: чужие
  // правки сливаются до записи, ETag становится If-Match условной записи.
  // GET не удался — публикация переносится: без свежего ETag PUT был бы
  // безусловным и мог бы затереть невиденные правки другого устройства;
  // операции остаются в outbox до следующего обмена.
  //
  // Результат публикации — часть исхода обмена (аудит 2026-12-16, №49): он
  // отбрасывался, и при упавшем planner-PUT (сеть, 412 после всех попыток,
  // 5xx) на фоне успешного корневого PUT обмен считался удачей — дожим гас,
  // а операции ждали в outbox следующей правки. Начатая и не удавшаяся
  // публикация — неудача обмена наравне с корневой (noteCasExchangeOutcome
  // в finally ниже). Публикация, которая не начиналась по независящим от сети
  // причинам — публиковать нечего, слияние отвергнуто хранилищем, узел версии
  // новее нашей (№47), — в исход не входит. А сорвавшееся чтение узла (сеть,
  // 5xx, 412) — неудача обмена наравне с упавшей публикацией: без прочитанного
  // узла публикация не начиналась, корневой PUT уходил, и операции ждали
  // следующей правки без всякого повтора (plannerReadFailure).
  let plannerAttempted = false;
  let plannerResponse = null;
  let plannerReadFailed = false;
  if (plannerPublishNode(loadPlannerEnvelope(), plannerOwnerUid())) {
    let plannerKnown = false;
    try {
      const plannerNode = await fetchPlannerNode();
      plannerKnown = true;
      if (plannerNode) {
        const mergeResult = applyPlannerNodeFromCloud(plannerNode);
        // 'rejected' (ТЗ V2 B4): хранилище отвергло сохранение слияния —
        // конверт НЕ включает чужой узел, а lastPlannerEtag уже его метка;
        // публикация уехала бы СТАРЫМ конвертом с НОВОЙ If-Match. Публикация
        // переносится: операции остаются в outbox до следующего обмена, как
        // при несостоявшемся чтении узла. В исход обмена не входит: отказ
        // локального хранилища повтором обмена не лечится.
        //
        // 'unsupported' (№47): узел версии новее нашей — публикация по его
        // ETag заменила бы данные будущей версии нашим снимком. Переносится
        // так же, но условие постоянно до обновления приложения: в исход
        // обмена не входит, дожима не взводит, корневой PUT идёт как раньше.
        if (mergeResult === 'rejected' || mergeResult === 'unsupported') {
          plannerKnown = false;
        }
      }
    } catch (e) {
      plannerKnown = false;
      plannerReadFailed = plannerReadFailure(e);
    }
    if (plannerKnown) {
      plannerResponse = await publishPlannerSnapshot();
      // Узел новой версии обнаружен посреди CAS-цикла: публикация остановлена
      // без записи — это не неудача обмена (№47)
      plannerAttempted = plannerResponse !== PLANNER_NODE_UNSUPPORTED;
      if (!plannerAttempted) plannerResponse = null;
    }
  }

  // Кольцо условной записи (ТЗ §1.4.2): PUT с If-Match по последнему
  // прочитанному ETag. 412 — серверный снимок изменился: перечитать,
  // слить (applyMergedFromCloud трогает и соседние разделы, и legacy-узел
  // plannerV1 корневого снимка), пересобрать тело и повторить. Максимум
  // PLANNER_CAS_ATTEMPTS попыток за цикл; дальше outbox честно ждёт
  // следующего цикла — глушение 412 безусловным PUT означало бы затирание
  // чужой правки.
  let casResponse = null;
  let casThrew = false;
  try {
    // Гейт ТЗ V2 B4: метка lastCloudEtag может указывать на снимок, который
    // хранилище НЕ сохранило (отказ записи слияния — флаг unmergedCloudVersion).
    // PUT по ней уехал бы СТАРЫМ телом и затёр бы чужую правку, которую мы
    // не приняли, а обмен отрапортовал бы об успехе. Повтор разрешён только
    // после успешного нового чтения, слияния и сохранения; не вышло — бросок
    // уводит обмен в честный провал (catch ниже: без записи SYNC_TS, без
    // снятия pending, фоновый дожим повторяет весь обмен).
    if (unmergedCloudVersion) {
      const refetched = await fetchCloudNode();
      if (refetched &&
          applyMergedFromCloud(refetched, { assumeNewer: true }) === false) {
        throw new Error('снимок сервера не сохранён в хранилище');
      }
      unmergedCloudVersion = false;
      if (refetched) previous = refetched;
    }
    // Метки нет, и причина не «сервер не отдаёт ETag»: чтение корня не
    // удалось, снимок не виден. Безусловный PUT затёр бы чужую правку —
    // обмен проваливается честно (catch ниже), дожим повторит его целиком.
    if (!lastCloudEtag && !cloudEtagUnavailable) {
      throw new Error('нет метки ETag: чтение корня не удалось, запись отложена');
    }
    let response = null;
    for (let attempt = 0; attempt < PLANNER_CAS_ATTEMPTS; attempt++) {
      // Пересчёт после каждого перечитывания. Lamport-бамп безусловный (Б-1,
      // часть 1): updatedAt — версия, а не время. Раньше при отставании сервера
      // больше часа (MARGIN) bump не применялся, и устройство с отставшими
      // часами могло опубликовать метку меньше уже существующей на сервере —
      // тогда устройство с часами вперёд не видело удаления. При cloudTs > 0
      // новая версия всегда не меньше cloudTs + 1.
      const localNow = Date.now();
      const cloudTs = lastCloudSnapshot ? Number(lastCloudSnapshot.updatedAt) || 0 : 0;
      finalTs = Math.max(finalTs, localNow);
      if (cloudTs > 0) {
        finalTs = Math.max(finalTs, cloudTs + 1);
      }
      // X-Firebase-ETag у PUT: RTDB возвращает ETag в ответе только на
      // запросах с этим заголовком — он нужен для обновления lastCloudEtag
      // после успеха (ниже)
      const putHeaders = { 'Content-Type': 'application/json', 'X-Firebase-ETag': 'true' };
      if (lastCloudEtag) putHeaders['If-Match'] = lastCloudEtag;
      response = await fetchWithTimeout(FIREBASE_URL + '.json', {
        method: 'PUT',
        headers: putHeaders,
        body: syncBody(finalTs, lastCloudSnapshot),
      });
      if (response.status !== 412 || attempt === PLANNER_CAS_ATTEMPTS - 1) break;
      let refetch = null;
      try {
        refetch = await fetchCloudNode();
      } catch (e) {
        refetch = null;
      }
      if (!refetch) break;
      // assumeNewer (ТЗ V2 B4.4): перечитанный после 412 снимок доказанно
      // другая версия — условная запись только что отказала, и гейт новизны
      // по updatedAt решать не может: локальные часы устройства могут стоять
      // далеко впереди/позади чужих. Доменные правила разделов разрешают
      // конфликт как обычно, безусловного overwrite нет. false — хранилище
      // отвергло сохранение слияния: следующий PUT уехал бы СТАРЫМ телом с
      // НОВОЙ If-Match (fetchCloudNode уже обновил lastCloudEtag) — прерываем
      // цикл без повторного PUT; флаг unmergedCloudVersion закрывает и
      // фоновые повторы до успешного нового чтения/слияния/сохранения.
      if (applyMergedFromCloud(refetch, { assumeNewer: true }) === false) {
        unmergedCloudVersion = true;
        break;
      }
      previous = refetch;
      // тело следующего PUT строится уже по слитому состоянию (syncBody
      // перечитывает envelope и разделы из хранилища); операции
      // неподтверждённой попытки остаются в outbox до удачного CAS
    }
    casResponse = response;
    if (response && response.ok) {
      // lastCloudEtag обновляется и от успешного PUT: сервер отвечает меткой
      // записанного значения. Без метки в ответе (заглушечный транспорт,
      // тесты) остаётся метка от GET — её достаточно, сервер не менялся.
      // Актуальная метка спасает следующий обмен от лишнего 412, если его
      // первый GET не удался и PUT пойдёт по последней известной метке.
      const putEtag = readResponseEtag(response);
      if (putEtag) lastCloudEtag = putEtag;
      // Метка времени — та же safe-запись, что и весь проект: сырой setItem
      // внутри этого try бросок квоты превращал бы успешный PUT в мнимый
      // сетевой сбой (catch ниже считает сетью любой бросок).
      safeSetItem(SYNC_TS_KEY, String(finalTs));
      // Очередь могла забрать таймер новой правки, пока старый PUT ещё в пути.
      // Такой ответ не подтверждает правку, которую отправит следующий обмен.
      if (!syncTimer && !syncQueued) clearSyncPending();
    }
    return response;
  } catch (e) {
    // Сеть отвалилась на PUT: до следующего успешного ответа сервер
    // считается недоступным, иначе cloudReachable залипает в true
    // и syncBody перестаёт беречь серверные привычки при пустом локальном списке.
    cloudReachable = false;
    casThrew = true;
  } finally {
    // Исход учитывается всегда, включая return из try: успех гасит фоновый
    // дожим, 412/сеть — взводят. Вызов из syncToCloudNow, но сам дожим потом
    // идёт только через syncToCloud (fireCasRetry).
    noteCasExchangeOutcome(casResponse, casThrew, plannerAttempted, plannerResponse, plannerReadFailed);
  }
}
// Тело PUT. Привычки берём локальные — кроме одного случая: сверка ни разу
// не дошла до сервера, а список у нас пуст. Пустой список здесь значит
// «не загрузили», а не «привычек нет», и PUT стёр бы серверные привычки,
// которых мы просто не видели. Тогда отправляем серверные (§13).
//
// plannerV1 в теле НЕТ: состояние планировщика уезжает отдельным PUT в
// выделенный соседний корень (FIREBASE_PLANNER_URL, publishPlannerSnapshot).
// Причина — клиент на кэше ниже v43 не знает ключа plannerV1, и его корневой
// PUT стирал узел с сервера; соседний корень корневой PUT не заменяет
// (та же дисциплина, что у FIREBASE_BACKUPS_URL). Корневой снимок, который
// ещё несёт legacy-plannerV1, теряет его с этого PUT — не потеря: миграция
// (migratePlannerFromRoot) уже скопировала снимок в выделенный узел.
//
// diaryV1 остаётся в этом же корне: его пишет дневниковый репозиторий, а
// корневой PUT заменяет узел целиком. Поэтому ключ переносится из наиболее
// свежего прочитанного снимка без доменного слияния; запись между GET и PUT
// отклонит If-Match (412), после чего снимок перечитается и повторится.
const PLANNER_CAS_ATTEMPTS = 5;

// Верхнеуровневые ключи, которые syncBody формирует сам или намеренно не
// отправляет (plannerV1 — отдельный узел, backups — прежнее расположение копий).
const ROOT_OWNED_KEYS = {
  habits: true, records: true, qaza: true, prayer: true, fast: true,
  qazaLog: true, sleep: true, schedule: true, archive: true, tombstones: true,
  sectionTs: true, updatedAt: true, plannerV1: true, backups: true,
};

function plannerPublishNode(env, uid) {
  if (!env) return null;
  if (!uid) return null;
  if (env.ownerUid && env.ownerUid !== uid) return null;
  const snapshot = env.snapshot;
  if (!snapshot || typeof snapshot !== 'object') return null;
  const hasContent = hasData(snapshot.entries) || hasData(snapshot.settings) ||
    hasData(snapshot.tombstones);
  if (!hasContent && !(Array.isArray(env.outbox) && env.outbox.length > 0)) return null;
  return snapshot;
}

// Конверт цельного раздела для снимка: {v, ts} с меткой записи раздела
// (sectionWrittenTs) — либо раздел как есть, если метки нет. Раздел, не
// записанный новой версией приложения (данные до внедрения конвертов), и
// отсутствующий раздел (null) конверта не получают: выдумывать им время
// публикации нельзя — публикация омолаживала бы раздел на каждом PUT'е, и
// сравнение конвертов сводилось бы к гонке публикаций, а не записей.
function publishSectionEnvelope(section, payload) {
  if (!payload) return payload;
  const ts = sectionWrittenTs(section);
  if (!ts) return payload;
  return { v: payload, ts: ts };
}

// Отправка нетронутого раздела не делает его новее чужой правки.
function computeSectionTs(name, ts, cloudTs, localWriteTs) {
  const hasLocalWrite = typeof localWriteTs === 'number' && localWriteTs > 0;
  if (!hasLocalWrite) return cloudTs || 0;
  return Math.max(ts, cloudTs || 0, localWriteTs);
}

// Значения records и qaza для тела PUT — с восстановлением разделов, чей
// локальный ключ оказался битым (аудит 2026-12-16, №48; маркеры —
// recordsKeyBroken и qazaKeyBroken в js/data/records.js и js/data/qaza.js).
// Прежде такой раздел уходил наверх как прочитался — пустым или одной новой
// отметкой, — и затирал серверную копию. Теперь раздел собирается заново из
// снимка, прочитанного в этом же обмене, с локальными правками поверх, и
// устройство пишет себе ровно то, что отправляет.
//
//   снимок неизвестен (узел не прочитан)   — маркер на месте, уходит локальное
//                                           состояние: защитить нечем;
//   в снимке раздела нет                   — защищать нечего: маркер снимается,
//                                           уходит локальное состояние;
//   раздел есть и валиден                  — восстановление: записи —
//                                           объединение по полям (поля сервера
//                                           и локальные правки, в споре
//                                           побеждает локальное), каза —
//                                           серверное состояние с наложенными
//                                           отметками; пишется в хранилище той
//                                           же атомарной записью, что и приём
//                                           снимка (writeStaged);
//   раздел есть, но не проходит валидатор  — уходит как прочитан: непонятое не
//                                           затирается (та же дисциплина, что у
//                                           planner-узла версии новее нашей,
//                                           №47); маркер остаётся до валидного
//                                           раздела.
//
// Отказ хранилища при записи (квота): storage:error эмитит writeStaged, тело
// всё равно несёт собранное — сервер получает лучшее из известного, — а маркер
// остаётся: следующий обмен повторит восстановление.
function recoverBrokenSections(previous) {
  const snapshot = previous && typeof previous === 'object' ? previous : null;
  const localRecords = loadRecords();
  const localQaza = loadQaza();
  const stage = [];
  let records = localRecords;
  let qaza = publishSectionEnvelope('qaza', localQaza);
  let recordsRecovered = false;
  let qazaRecovered = false;

  if (snapshot && recordsKeyBroken()) {
    const server = snapshot.records;
    if (server === undefined || server === null) {
      recordsClearBroken();
    } else if (!validCloudRecords(server)) {
      records = server;
    } else {
      // Объединение по полям — двумя вызовами mergeRecordsByDay: первый
      // приводит серверные дни (без значений удалённых привычек), второй
      // накладывает локальные правки — в спорящих полях побеждает локальное,
      // остальные поля серверного дня остаются. Одним вызовом не выйти:
      // cloudWins=false оставил бы день целиком локальным и потерял бы
      // остальные поля этого дня, cloudWins=true — наоборот, отдал бы спор
      // серверной стороне.
      const tombstones = loadTombstones();
      records = mergeRecordsByDay(
        mergeRecordsByDay({}, server, false, { tombstones: tombstones }),
        localRecords, true, { tombstones: tombstones });
      stage.push({ key: STORAGE_KEYS.records, value: JSON.stringify(records), section: 'records' });
      recordsRecovered = true;
    }
  }

  if (snapshot && qazaKeyBroken()) {
    const incoming = unwrapSection(snapshot.qaza);
    if (incoming.v === undefined || incoming.v === null) {
      qazaClearBroken();
    } else if (!validCloudQaza(incoming.v)) {
      qaza = snapshot.qaza;
    } else {
      // Отметки, сделанные при битом ключе, накладываются на серверное
      // состояние (решение владельца 20.12.2026: воспроизвести, а не
      // отбросить — иначе в журнале и счётчике дня остались бы следы отметки,
      // которой нет)
      const restored = replayQazaMarks(incoming.v, localQaza.history);
      // Счётчик дня (h6) при битом ключе считался от стартовой (неверной)
      // очереди и не знал серверных отметок этого дня — пересчитываем после
      // наложения журнала и пишем записи, если хоть один день изменился.
      const h6Changed = recomputeQazaH6(records, restored, localQaza.history);
      stage.push({ key: QAZA_STORAGE_KEY, value: JSON.stringify(restored), section: 'qaza' });
      if (h6Changed > 0) {
        stage.push({ key: STORAGE_KEYS.records, value: JSON.stringify(records), section: 'records' });
      }
      qazaRecovered = true;
      // Без локальных отметок состояние равно серверному — его конверт уходит
      // как прочитан, с серверной меткой записи
      qaza = localQaza.history.length > 0
        ? publishSectionEnvelope('qaza', restored)
        : snapshot.qaza;
    }
  }

  if (stage.length > 0 && writeStaged(stage)) {
    if (recordsRecovered) recordsClearBroken();
    if (qazaRecovered) qazaClearBroken();
    // Восстановленные разделы уже в хранилище: подписчик sync:applied
    // перечитает состояние и перерисует, как после приёма снимка
    bus.emit('sync:applied');
  }
  return { records: records, qaza: qaza };
}

function syncBody(ts, previous) {
  setSyncing(true);
  try {
    let habits = loadHabits();
    if (!cloudReachable && !hasData(habits) && previous && hasData(previous.habits)) {
      habits = previous.habits;
    }
    // Разделы с битым ключом восстанавливаются из только что прочитанного
    // снимка (№48): уходит собранное, а не пустота или одна новая отметка
    const recovered = recoverBrokenSections(previous);
    const body = {
      habits: habits,
      records: recovered.records,
      // Цельные разделы — в конвертах {v, ts} (P1-3): приёмник сравнивает
      // метки записи разделов и не затирает свежую локальную правку старым
      // снимком. Для старых клиентов форма раздела меняется: их валидаторы
      // отвергнут объект {v, ts} целиком — их данные от этого не портятся,
      // но обновления этих разделов от новой версии они не получат (принятый
      // аудитом компромисс: «новый формат побеждает при первом же обмене»).
      qaza: recovered.qaza,
      prayer: publishSectionEnvelope('prayer', loadPrayer() || {}),
      // Счётчика нет — наверх уходит null. Ноль счётчиком быть не перестаёт:
      // объект с remaining: 0 остаётся объектом и уезжает как есть.
      fast: publishSectionEnvelope('fast', loadFast() || null),
      // Журнала нет — наверх уходит null. Пустой журнал (entries: [])
      // остаётся объектом и уезжает как есть.
      qazaLog: loadQazaLog() || null,
      // Записи о сне нет — наверх уходит null. Пустого объекта здесь быть
      // не может: loadSleep() возвращает либо полную запись, либо null.
      sleep: loadSleep() || null,
      schedule: publishSectionEnvelope('schedule', loadSchedule()),
      // Архив — сводки старше года (js/data/archive.js): второе устройство
      // получает суммы срезанной детализации вместе со снимком.
      archive: loadArchive() || null,
      // Надгробия удалённых привычек (js/data/habits.js): след удаления,
      // из-за которого аддитивное слияние не воскресит привычку. Пустой
      // объект уезжает как есть — раздел необязательный, получатель пустоту
      // просто пропустит.
      tombstones: loadTombstones(),
      // Метки нетронутых разделов сохраняются: повторный PUT не омолаживает их.
      sectionTs: {
        habits: computeSectionTs('habits', ts, sectionTsOf(previous, 'habits', previous && previous.updatedAt), hasSyncPending('habits') ? ts : 0),
        records: computeSectionTs('records', ts, sectionTsOf(previous, 'records', previous && previous.updatedAt), hasSyncPending('records') ? ts : 0),
        qaza: computeSectionTs('qaza', ts, sectionTsOf(previous, 'qaza', previous && previous.updatedAt), sectionWrittenTs('qaza')),
        prayer: computeSectionTs('prayer', ts, sectionTsOf(previous, 'prayer', previous && previous.updatedAt), sectionWrittenTs('prayer')),
        fast: computeSectionTs('fast', ts, sectionTsOf(previous, 'fast', previous && previous.updatedAt), sectionWrittenTs('fast')),
        qazaLog: computeSectionTs('qazaLog', ts, sectionTsOf(previous, 'qazaLog', previous && previous.updatedAt), hasSyncPending('qazaLog') ? ts : 0),
        sleep: computeSectionTs('sleep', ts, sectionTsOf(previous, 'sleep', previous && previous.updatedAt), hasSyncPending('sleep') ? ts : 0),
        schedule: computeSectionTs('schedule', ts, sectionTsOf(previous, 'schedule', previous && previous.updatedAt), sectionWrittenTs('schedule')),
        tombstones: ts,
      },
      updatedAt: ts,
    };
    if (previous && typeof previous === 'object') {
      // Остальные верхнеуровневые ключи сервера (раздел более новой версии
      // приложения, diaryV1) клиент не знает и не сливает: PUT заменяет узел
      // целиком, поэтому они переносятся как есть. Свои разделы и устаревшие
      // plannerV1/backups не переносятся.
      const keys = Object.keys(previous);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key === '__proto__' || ROOT_OWNED_KEYS[key] === true) continue;
        body[key] = previous[key];
      }
    }
    return JSON.stringify(body);
  } finally {
    setSyncing(false);
  }
}

// Подтверждение публикации plannerV1: операции уходят из outbox ТОЛЬКО
// после успешного CAS. Падение между CAS и ack безопасно: повтор отправит
// те же opId/версии, merge идемпотентен.
function ackPlannerPublish(info) {
  if (!info || !Array.isArray(info.publishedOpIds)) return;
  const env = loadPlannerEnvelope();
  if (!env) return;
  const published = {};
  for (let i = 0; i < info.publishedOpIds.length; i++) published[info.publishedOpIds[i]] = true;
  let changed = false;
  const kept = [];
  for (let i = 0; i < env.outbox.length; i++) {
    if (published[env.outbox[i].opId]) { changed = true; continue; }
    kept.push(env.outbox[i]);
  }
  if (info.ownerUid && !env.ownerUid) {
    env.ownerUid = info.ownerUid;
    changed = true;
  }
  if (!changed) return;
  env.outbox = kept;
  // сбой записи envelope не отменяет успех CAS: операции останутся в outbox
  // и будут подтверждены в следующем цикле той же идемпотентной доставкой
  savePlannerEnvelope(env);
}

// ── plannerV1 в выделенном корне (FIREBASE_PLANNER_URL) ─────────────────────
// Состояние планировщика живёт соседним корнем, а не ребёнком рабочего узла:
// клиент на кэше ниже v43 ключа plannerV1 не знает, и его корневой PUT стирал
// узел с сервера (журнал заходит 2026-11-05). Соседний корень корневой
// PUT не заменяет (та же дисциплина, что у узла бэкапов), поэтому данные
// переживают любой его PUT. Правила узла — запись только владельцу.

// ETag выделенного узла. Отдельно от lastCloudEtag: это два независимых
// узла с независимыми версиями, и If-Match от корня на planner-узле всегда
// дал бы 412.
let lastPlannerEtag = null;

// Публикация остановлена без записи: перечитанный после 412 узел оказался
// версии новее нашей (№47). Не ответ и не null (null — сетевой сбой, неудача
// обмена): вызывающий не считает такую публикацию ни неудачей, ни успехом —
// операции ждут обновления приложения.
const PLANNER_NODE_UNSUPPORTED = { unsupported: true };

// Чтение выделенного узла. Возвращает снимок или null, если узел пуст;
// при ошибке сети бросает — вызывающий решает, публиковать ли вслепую.
async function fetchPlannerNode() {
  const response = await fetchWithTimeout(FIREBASE_PLANNER_URL + '.json', {
    headers: { 'X-Firebase-ETag': 'true' },
  });
  if (!response.ok) {
    // Статус — с собой: по нему syncToCloudNow решает, неудача ли обмена
    // сорвавшееся чтение (plannerReadFailure)
    const err = new Error('нет ответа');
    err.status = response.status;
    throw err;
  }
  lastPlannerEtag = readResponseEtag(response);
  const node = await response.json();
  if (!node || typeof node !== 'object') return null;
  return node;
}

// Чужой снимок выделенного узла → локальный envelope и список Матрицы.
// Слияние то же, что у корневого снимка (planPlannerApply), но вокруг нет
// общего stage трёх фаз, поэтому запись немедленная и с откатом в духе
// saveTasks (js/data/matrix.js): сначала envelope, потом список; список не
// лег — envelope возвращается к прежним байтам.
// Возвращает явный результат (ТЗ V2 B4, контракт 0.5 §6.5):
//   'applied'   — слито и записано;
//   'unchanged' — применять нечего (узел пуст, не спорит с локальным по
//                 версиям, чужой владелец, отклонён валидатором): хранилище
//                 уже включает всё, что несёт узел, PUT по его ETag допустим;
//   'rejected'  — хранилище отвергло запись (откат сделан, storage:error
//                 эмитит safeSetItem): состояние НЕ включает узел, и PUT по
//                 его ETag уехал бы старым конвертом — CAS-цикл публикации
//                 обязан прерваться без повторного PUT;
//   'unsupported' — узел версии новее нашей (№47): локальное состояние целое,
//                 но PUT по ETag этого узла запрещён — заменил бы данные
//                 будущей версии нашим снимком (контракт merge.js: неизвестная
//                 версия НЕ удаляется молча). Публикация переносится.
function applyPlannerNodeFromCloud(cloudRaw) {
  const planned = planPlannerApply(cloudRaw);
  if (!planned) {
    // planPlannerApply на узел новой версии возвращает null — как и на
    // «применять нечего»; публикация обязана их различать
    return plannerNodeUnsupported(cloudRaw) ? 'unsupported' : 'unchanged';
  }
  let rawBefore = null;
  try {
    rawBefore = localStorage.getItem(STORAGE_KEYS.plannerEnvelope);
  } catch (e) {
    rawBefore = null;
  }
  if (!safeSetItem(STORAGE_KEYS.plannerEnvelope, planned.envValue)) return 'rejected';
  if (!safeSetItem(MATRIX_STORAGE_KEY, planned.tasksValue)) {
    if (rawBefore === null) {
      try { localStorage.removeItem(STORAGE_KEYS.plannerEnvelope); } catch (e) { /* уже пусто */ }
    } else {
      safeSetItem(STORAGE_KEYS.plannerEnvelope, rawBefore);
    }
    bus.emit('storage:error');
    return 'rejected';
  }
  // Список Матрицы изменился: перерисовку делает подписчик sync:applied (§11v)
  bus.emit('sync:applied');
  return 'applied';
}

// Публикация снимка в выделенный узел своим CAS-контуром: If-Match по ETag
// узла, 412 — перечитать, слить, пересобрать снимок из обновлённого envelope
// и повторить; максимум PLANNER_CAS_ATTEMPTS за цикл. Операции outbox
// подтверждаются только после успешного PUT (ackPlannerPublish) — тот же
// контракт, что был у plannerV1 внутри корневого PUT. Сеть/отказ — outbox
// сохраняется и доезжает следующим обменом.
async function publishPlannerSnapshot() {
  let info = null;
  try {
    let response = null;
    for (let attempt = 0; attempt < PLANNER_CAS_ATTEMPTS; attempt++) {
      const env = loadPlannerEnvelope();
      const uid = plannerOwnerUid();
      const snapshot = plannerPublishNode(env, uid);
      if (!snapshot) return null;
      info = {
        publishedOpIds: (env.outbox || []).map(function (o) { return o.opId; }),
        ownerUid: uid,
      };
      const putHeaders = { 'Content-Type': 'application/json' };
      if (lastPlannerEtag) putHeaders['If-Match'] = lastPlannerEtag;
      response = await fetchWithTimeout(FIREBASE_PLANNER_URL + '.json', {
        method: 'PUT',
        headers: putHeaders,
        body: JSON.stringify(snapshot),
      });
      if (response.status !== 412 || attempt === PLANNER_CAS_ATTEMPTS - 1) break;
      // 412: узел изменился под нами. Повторное чтение отличает «узел стал
      // пуст» (легальный ответ — повторяем PUT уже с новым ETag) от «сети
      // нет» (повторный PUT был бы безусловным слепым — переносим на
      // следующий обмен, как и при первой неудаче чтения).
      let refetch = null;
      let refetchOk = false;
      try {
        refetch = await fetchPlannerNode();
        refetchOk = true;
      } catch (e) {
        refetchOk = false;
      }
      if (!refetchOk) break;
      if (refetch) {
        const mergeResult = applyPlannerNodeFromCloud(refetch);
        // 'unsupported' (№47): перечитанный узел версии новее нашей —
        // следующая попытка шла бы уже по его ETag и затёрла бы его
        if (mergeResult === 'unsupported') return PLANNER_NODE_UNSUPPORTED;
        // 'rejected' (ТЗ V2 B4): хранилище отвергло сохранение слияния —
        // PUT старого конверта с новой If-Match запрещён, цикл прерывается
        // без повторного PUT; outbox ждёт следующего обмена (фоновый дожим
        // повторяет весь обмен, включая новое чтение и слияние).
        if (mergeResult === 'rejected') break;
      }
      // снимок следующей попытки перечитывается из envelope в начале цикла
    }
    if (response && response.ok) ackPlannerPublish(info);
    return response;
  } catch (e) {
    return null;
  }
}

// Миграция при первой загрузке: снимок plannerV1, лежащий в корневом узле
// (туда писали клиенты до выноса на соседний корень), переносится в
// выделенный узел. Вызывается только когда выделенный узел ТОЧНО пуст —
// сверка только что прочитала его, — поэтому перезаписать чужие данные
// миграция не может. Повторяемая: непустой выделенный узел и мусор вместо
// снимка — no-op; не вышло скопировать — повтор при следующей сверке.
async function migratePlannerFromRoot(rootSnapshot) {
  const legacy = rootSnapshot && typeof rootSnapshot === 'object'
    ? rootSnapshot.plannerV1
    : null;
  if (!legacy) return false;
  const normalized = normalizePlannerV1(legacy);
  if (!normalized.ok) return false;
  const snapshot = normalized.snapshot;
  if (!hasData(snapshot.entries) && !hasData(snapshot.settings) &&
      !hasData(snapshot.tombstones)) return false;
  const putHeaders = { 'Content-Type': 'application/json' };
  // If-Match по только что прочитанному пустому узлу: если другое устройство
  // мигрировало одновременно с нами, сервер ответит 412 — и правильно, его
  // копия уже там, повторная не нужна.
  if (lastPlannerEtag) putHeaders['If-Match'] = lastPlannerEtag;
  try {
    const response = await fetchWithTimeout(FIREBASE_PLANNER_URL + '.json', {
      method: 'PUT',
      headers: putHeaders,
      body: JSON.stringify(snapshot),
    });
    // 401/403 (правила узла ещё не опубликованы владельцем) и другие не-ok —
    // копия не состоялась: помечаем неудачей, чтобы следующая сверка
    // повторила перенос вместо того, чтобы считать его свершившимся
    if (!response.ok) return false;
  } catch (e) {
    return false;
  }
  // Данные в безопасном месте: сливаются и в локальный envelope, чтобы
  // устройство, чей корневой снимок не свежее, всё равно увидело Матрицу
  applyPlannerNodeFromCloud(snapshot);
  return true;
}
// Обычное чтение узла данных без копии в бэкапы. Возвращает объект снимка
// или null, если узел пуст; при ошибке сети бросает — вызывающий решает,
// критична ли ему ошибка (backupCloudSnapshot глотает, цикл 412 в
// syncToCloudNow при отказе перечитывания выходит без повторного PUT).
// Токен и таймаут — в общей обёртке fetchWithTimeout.
//
// ETag: GET запрашивает метку заголовком X-Firebase-ETag (ТЗ §1.4.2).
// Последняя прочитанная метка хранится в lastCloudEtag и надевается на PUT
// как If-Match: «второй GET без CAS» гонку не закрывает — между чтением и
// записью любой обмен двигает серверный снимок, и только условная запись
// замечает это отказом 412. Сервер без ETag (старый заглушечный транспорт,
// тесты) — If-Match не шлётся, PUT остаётся безусловным, как раньше.
let lastCloudEtag = null;
// Последний реально прочитанный корневой снимок. Нужен отдельно от previous
// в syncToCloudNow: при throttle бэкапов backupCloudSnapshot возвращает null,
// но корневой PUT всё равно должен сохранить diaryV1. Пустой GET обнуляет
// снимок, поэтому удалённый с сервера дневник не воскресает из старой копии.
let lastCloudSnapshot = null;
// Момент последней успешной копии в узел бэкапов (Г2), null — копии в этой
// сессии ещё не было. Переменная модульная, не в хранилище: после загрузки
// страницы троттлинг не держит и копия не ждёт конца интервала. Безусловной
// она при этом не стала: снимается только с изменившегося сервера
// (BACKUP_ETAG_KEY ниже, аудит 2026-12-16 №71).
let lastBackupAt = null;

function readResponseEtag(response) {
  if (!response || !response.headers || typeof response.headers.get !== 'function') return null;
  const value = response.headers.get('etag');
  return typeof value === 'string' && value !== '' ? value : null;
}

async function fetchCloudNode() {
  const response = await fetchWithTimeout(FIREBASE_URL + '.json', {
    headers: { 'X-Firebase-ETag': 'true' },
  });
  if (!response.ok) throw new Error('нет ответа');
  // Сначала тело: при обрыве response.json() пара «снимок+метка» обязана
  // остаться от предыдущего успешного чтения. Иначе новая метка уживалась бы
  // со старым снимком, гейт «нет метки» (sync.js:563) не срабатывал, и PUT
  // уходил бы с If-Match по новой метке и телом по старому снимку (без
  // слияния и без чужих разделов вроде diaryV1) — потеря чужих правок.
  const previous = await response.json();
  lastCloudSnapshot = previous && typeof previous === 'object' ? previous : null;
  const etag = readResponseEtag(response);
  lastCloudEtag = etag;
  noteCloudEtagSupport(etag);
  return lastCloudSnapshot;
}
// Сервер ответил на чтение, но ETag не отдал (прокси срезает заголовок,
// заглушечный транспорт): условная запись невозможна. Отличие от «чтение не
// удалось»: там снимка не видели вовсе, и PUT ушёл бы вслепую.
let cloudEtagUnavailable = false;
let cloudEtagWarned = false;
function noteCloudEtagSupport(etag) {
  cloudEtagUnavailable = etag === null;
  if (cloudEtagUnavailable && !cloudEtagWarned) {
    cloudEtagWarned = true;
    console.warn('YouPlanner: сервер не вернул ETag, защита корневого PUT от гонок (If-Match) недоступна');
  }
}
// Кладёт в отдельный узел бэкапов копию того, что сейчас лежит на сервере:
// запись затирает чужой снимок, и без копии его не вернуть. Копии лежат
// отдельными детьми /backups/{millis}.json (YP-05): PUT целого списка
// перезаписывал бы все BACKUP_LIMIT полных снимков при добавлении одного —
// мегабайты на каждую копию. Пустой узел копировать нечего. Узел бэкапов —
// соседний корень (FIREBASE_BACKUPS_URL), а не ребёнок данных: иначе PUT
// основного узла стирал бы копии (см. выше).
// Возвращает предыдущий узел: не вышло записать копию — отправку это
// не отменяет, и узел всё равно нужен вызывающему. Троттлинг (Г2): чаще
// раза за BACKUP_MIN_INTERVAL_MS возвращается null сразу, без запросов.
// Чтения последовательны: сначала снимок данных, затем shallow-чтение ключей
// узла бэкапов и запись копии (GET+GET → PUT → DELETE при переполнении),
// каждый запрос ждёт предыдущего. Снимок нужен и копии, и вызывающему,
// поэтому он идёт первым.
// Копия снимается только с изменившегося сервера: ETag узла сверяется с
// меткой последней успешной копии (BACKUP_ETAG_KEY, №71). Троттлинг выше
// теряется при загрузке страницы, и без этой сверки каждое открытие добавляло
// копию неизменившихся данных и вытесняло прежние.
export async function backupCloudSnapshot() {
  // Гейт стоит внутри, а не у вызова в syncToCloudNow: через эту функцию
  // идут все обмены — стартовая синхронизация, ручная кнопка, flushPendingSync
  // — и правило троттлинга для всех одно.
  if (lastBackupAt !== null && Date.now() - lastBackupAt < BACKUP_MIN_INTERVAL_MS) {
    return null;
  }
  try {
    const previous = await fetchCloudNode();
    if (!previous) return null;

    // Сервер не менялся с последней снятой копии (№71): совпавшая метка
    // освобождает от копии, чтения ключей и ротации, а снимок по-прежнему
    // нужен вызывающему. Метка троттлинга ставится той же записью, что и
    // после успешной копии. Сервер без ETag (cloudEtagUnavailable) метки не
    // даёт — там копия снимается, как раньше.
    const etag = lastCloudEtag;
    if (etag !== null && etag === loadBackupEtag()) {
      lastBackupAt = Date.now();
      return previous;
    }

    // Снимки старой схемы могли тащить вложенный backups от прежнего
    // расположения: в новую историю его не кладём, иначе копии
    // вкладывались бы друг в друга и раздували узел.
    const snapshot = Object.assign({}, previous);
    delete snapshot.backups;

    // Копия — best-effort: её сбой отправку не отменяет, но previous
    // всё равно нужен вызывающему.
    try {
      // Shallow-чтение: только ключи узла бэкапов, без тел снимков —
      // они занимали бы мегабайты ради одного счётчика.
      const keysResponse = await fetchWithTimeout(FIREBASE_BACKUPS_URL + '.json?shallow=true');
      if (!keysResponse.ok) throw new Error('нет ответа');
      const keysIndex = await keysResponse.json();
      const keys = keysIndex && typeof keysIndex === 'object' && !Array.isArray(keysIndex)
        ? Object.keys(keysIndex)
        : [];

      // Новый снимок — отдельным ребёнком /backups/{millis}.json, телом
      // ровно один снимок данных (без поля backups, см. выше).
      const copyResponse = await fetchWithTimeout(
        FIREBASE_BACKUPS_URL + '/' + String(Date.now()) + '.json',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(snapshot),
        },
      );

      // Метка троттлинга — только после успешного PUT копии: сорвавшаяся
      // копия не глушит следующие попытки, следующая отправка повторит.
      if (copyResponse && copyResponse.ok) {
        lastBackupAt = Date.now();
        // Метка версии — тоже только после успешной копии: неудачная не
        // должна навсегда освободить сервер от следующей (№71)
        if (etag !== null) safeSetItem(BACKUP_ETAG_KEY, etag);
      }

      // Ротация (YP-05): копий с новой стало больше BACKUP_LIMIT — самая
      // старая уходит. Минимальный ключ = самая старая копия:
      // millisecond-ключи сортируются лексикографически = хронологически.
      // Ротация после успешного PUT: срыв копии не должен уменьшать историю.
      if (copyResponse && copyResponse.ok && keys.length + 1 > BACKUP_LIMIT) {
        const oldest = keys.slice().sort()[0];
        if (oldest) {
          await fetchWithTimeout(
            FIREBASE_BACKUPS_URL + '/' + encodeURIComponent(oldest) + '.json',
            { method: 'DELETE' },
          );
        }
      }
    } catch (e) {
      // не вышло записать копию — данные всё равно отправит syncToCloudNow
    }
    return previous;
  } catch (e) {
    return null;
  }
}
// Отложенная отправка: несколько правок подряд дают один PUT.
// options.pending === false — вызов не от правки (событие 'online'): отправку
// ставим, но syncPending не взводим. Иначе возвращение сети запирало бы
// серверный снимок без единой локальной правки — на чистом устройстве это
// оставляло дефолты и отправляло их наверх (баг владельца 2026-11-12).
export function scheduleSync(options) {
  // Pending ставят сохраняющие функции конкретных разделов до события.
  // Здесь только очередь: сетевое событие само по себе не является правкой.
  if (syncing) return;
  if (!cloudReady) return;

  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(function () {
    syncTimer = null;
    syncToCloud();
  }, SYNC_DEBOUNCE_MS);
}
// Что делать со списком привычек после первой сверки. Пустое хранилище само
// по себе не значит, что привычек нет: это «ещё не знаем». Дефолты пишутся
// только тогда, когда сервер ответил и подтвердил, что он пуст, — иначе
// пустая таблица честнее выдуманного списка (§13). Запись идёт под
// saveNormalized, поэтому syncPending она не взводит, а отправку забирает
export function settleHabitsAfterSync(result) {
  const reachable = !!result && result.reachable === true;
  const previouslyInitialized = localStorage.getItem(STORAGE_KEYS.habitsInitialized) === '1';
  const hasPriorTombstones = Object.keys(loadTombstones()).length > 0;

  if (reachable && result.serverEmpty && !hasData(loadHabits()) &&
      !previouslyInitialized && !hasPriorTombstones) {
    const defaults = DEFAULT_HABITS.map(function (h) { return defaultHabit(h.id); });
    saveNormalized(function () { saveHabits(defaults); });
    markMigration('press');
  }

  // Миграция ждёт конца сверки: до неё список ещё может приехать с сервера
  migratePressHabit();
}

// Взводится init'ом после первой сверки: до этого отправка запрещена,
// а переприсваивать импортированный let из app.js нельзя — поэтому доступ.
export function markCloudReady() {
  cloudReady = true;
}

// Уход со вкладки с несделанной отложенной правкой: debounce снимается
// и отправка уходит сразу — приложение могут закрыть раньше таймера.
export function flushPendingSync() {
  if (!syncTimer) return;
  clearTimeout(syncTimer);
  syncTimer = null;
  syncToCloud();
}

// Сеть вернулась: не ждём конца backoff. Немедленный обмен через syncToCloud
// (очередь syncExchange, если что-то уже идёт). До первой сверки отправлять
// нельзя: локальное состояние ещё не сверено с серверным, PUT затёр бы чужие
// данные — поэтому гейт cloudReady, как у scheduleSync.
// Вешаем аккуратно: window может не быть (чистый Node) или addEventListener
// отсутствовать (песочница со старым хелпером).
if (typeof window !== 'undefined' && window && typeof window.addEventListener === 'function') {
  window.addEventListener('online', function () {
    resetCasRetryAfterSuccess();
    if (!cloudReady) return;
    syncToCloud();
  });
}
