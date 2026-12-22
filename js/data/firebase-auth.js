// Аутентификация Firebase через REST identitytoolkit: двух режимов.
// Firebase SDK в проекте запрещён (ни одной сторонней библиотеки), поэтому
// протокол говорим напрямую POST-запросами.
//
// 1. Анонимный (режим по умолчанию): знакомому устройству — обмен
//    refresh-токена на свежий idToken, новому — signUp, который заводит
//    анонимный аккаунт. У анонимного аккаунта UID свой на каждое устройство,
//    поэтому он годится только пока база публична.
// 2. Постоянный аккаунт владельца: вход по email/паролю
//    (accounts:signInWithPassword). Все устройства хозяина входят в один и
//    тот же аккаунт, его uid — единственный, который database.rules.json
//    пишет в .read/.write. С этого момента анонимный signUp запрещён:
//    молча заведённый анонимный аккаунт дал бы токен с чужим uid, правила
//    ответили бы PERMISSION_DENIED, и синхронизация пропала бы без причины.
//
// Токен прикладывается к запросам синхронизации легаси-параметром
// ?auth=<idToken> централизованно, в единственной обёртке fetchWithTimeout
// (js/sync/sync.js). Возврат с Bearer-заголовка (эпик-3): живая проверка
// 2026-11-07 — RTDB REST отвечает 401 «Unauthorized request.» на Bearer с
// Firebase ID-токеном при любой свежести, ID-токен он признаёт только в
// ?auth= (Bearer — для OAuth2 access-токенов). Минус: URL оседает в логах
// серверов; компенсация — App Check (список «Предложено»).
//
// Контракт: getAuthToken() разрешается строкой idToken либо null. null —
// «аутентификации нет, работаем локально»: синк обязан продолжаться без
// токена и владеть умением различить 403 (см. sync:denied там же).
// Любая причина — пустой ключ, офлайн, отказ сервера, битый ответ, нет
// сессии владельца — даёт null и не бросает исключений: auth здесь расходник,
// а не условие работы приложения. ownerSignIn() — единственное место, где
// неудача бросается наружу: её показывает человек, нажавший «Войти».
//
// Если протухший id-токен всё-таки доехал до сервера данных (часы устройства
// врут, страница спала дольше часа), тот отвечает 401 «токен просрочен» —
// обёртка данных (js/sync/sync.js) зовёт forceRefreshAuthToken() ниже:
// обменять refresh-токен на новый и повторить запрос один раз.

import { bus } from '../core/bus.js';
import { timeoutGuard } from '../core/dom.js';

// Web API Key web-приложения Firebase. Владелец вписывает ключ из Firebase
// Console (Project settings → General): ключ web-приложений не секрет —
// он идентифицирует проект, а не пользователя, и свободно живёт в клиентском
// коде. Пустая строка = аутентификация выключена целиком, сеть не дёргается.
// let, а не const: setFirebaseApiKey() ниже переписывает ключ из тестов,
// не редактируя исходник.
export let FIREBASE_WEB_API_KEY = 'AIzaSyDux6B8kQ7jmZ_txjxlb2KRHhURawuivTk';

// Refresh-токен устройства. Сознательно НЕ в STORAGE_KEYS (js/data/storage.js):
// как api_key ассистента, это локальная механика устройства, а не данные
// пользователя — в синхронизацию, копии и экспорт он не входит.
export const AUTH_REFRESH_KEY = 'youplanner.fb.refresh';

// Запись постоянного аккаунта владельца: {"email":"…","uid":"…"}. По ней
// приложение узнаёт режим владельца, и по ней же человек читает UID, который
// нужно вшить в database.rules.json (uid выдаёт Firebase, в коде его нет).
// Пароль тут не хранится намеренно: только refresh-токен, как у анонимного
// режима. Ключ также НЕ в STORAGE_KEYS — по тем же причинам.
export const AUTH_OWNER_KEY = 'youplanner.fb.owner';

// Пауза после неудачи аутентификации. Синк зовёт getAuthToken() перед каждым
// обменом (до пяти раз за отправку): офлайн не должен платить сетевой
// попыткой каждый раз, поэтому после первой же неудачи 5 минут отвечаем
// null сразу, не выходя в сеть.
const AUTH_PAUSE_MS = 5 * 60 * 1000;

// Только эти 400-сообщения = доказанная смерть токена (forcedSignOut).
const FATAL_TOKEN_ERRORS = ['INVALID_REFRESH_TOKEN', 'TOKEN_EXPIRED', 'USER_DISABLED', 'USER_NOT_FOUND'];
// Backoff временных 4xx: 30 с, удвоение до потолка 5 мин, сброс успехом/входом/выходом.
const AUTH_BACKOFF_BASE_MS = 30000;
const AUTH_BACKOFF_MAX_MS = 5 * 60 * 1000;

// Свой таймаут auth-запросов — увеличенный, он обязан быть ДЛИННЕЕ синкового
// SYNC_TIMEOUT_MS (20 с, js/sync/sync.js). Выбирается по URL автоматически:
// authPost ниже ходит только на авторизационные домены (securetoken и
// identitytoolkit), запросы данных идут через fetchWithTimeout в sync.js со
// своим таймаутом и этого числа не видят. Почему длиннее данных: обмен
// refresh-токена на медленной сети идёт дольше 20 с, и прежний короткий
// таймаут убивал запрос с «Fetch is aborted» раньше ответа securetoken —
// refresh срывался, 401 оставался, синк падал в отказ (баг владельца,
// 2026-11-07). Долгий висяк аутентификации при этом не страшен: после первой
// же неудачи getAuthToken() уходит в 5-минутную паузу (AUTH_PAUSE_MS выше),
// так что задерживается один обмен, а не каждый, — а сам обмен случается
// раз в час жизни токена.
const AUTH_TIMEOUT_MS = 30000;

// Память модуля, не localStorage: кэш токена { token, expiresAt } и метка,
// до которой сеть не дёргаем. Перезагрузка страницы их теряет — refresh-токен
// в localStorage переживает её без повторного signUp'а.
let authCache = null;
let authPausedUntil = 0;
let authBackoffMs = 0;
// true, пока действует backoff временного 4xx: getAuthToken не перезатирает
// паузу фиксированными 5 минутами (сохраняет расчётный backoff).
let transientAuthFailure = false;
// Копия записи владельца. Нужна на случай недоступного хранилища (приватный
// режим Safari, квота): сессия, введённая в этой вкладке, не должна
// соскальзывать в анонимный режим — он запрещён ровно тем фактом входа.
let ownerAccount = null;
// Обещание идущего прямо сейчас обмена refresh-токена. Несколько запросов
// данных, разом упёршись в 401 «токен просрочен», делят ОДИН обмен, а не
// штампуют пять POST'ов к securetoken (forceRefreshAuthToken ниже).
let refreshInFlight = null;

// Поколение сессии. ownerSignOut() наращивает счётчик: обмены и входы,
// начатые ДО выхода, при возврате ответа сверяют его и выбрасывают результат —
// иначе опоздавший ответ securetoken записал бы свежую пару токенов владельца
// обратно в хранилище уже ПОСЛЕ кнопки «Выйти», и «разлогиненное» устройство
// продолжало бы ходить в базу с uid владельца (аудит секретов, задача 3.1).
// ownerSignIn() тоже наращивает счётчик — ДВАЖДЫ (см. комментарии в теле):
// до сети и после записи владельческих токенов. Без этого опоздавший ответ
// анонимного обмена затирал бы только что записанную владельческую сессию.
let authSession = 0;
// «Сессия истекла» уже показана в этой загрузке: событие уходит один раз,
// иначе пять запросов подряд сыпали бы пять тостов. Сбрасывается входом и тестами.
let authExpiredEmitted = false;

// Точка конфигурации и тестов: владелец правит константу выше в файле,
// песочница и тесты подставляют ключ этой функцией, исходник не трогая.
export function setFirebaseApiKey(key) {
  FIREBASE_WEB_API_KEY = String(key || '');
}

// Сброс памяти модуля между кейсами: кэш и пауза стираются, localStorage
// не трогается — персистентность refresh-токена проверяется поверх него.
export function resetAuthForTests() {
  authCache = null;
  authPausedUntil = 0;
  authBackoffMs = 0;
  transientAuthFailure = false;
  authExpiredEmitted = false;
  ownerAccount = null;
  refreshInFlight = null;
}

// POST к одному из двух auth-доменов. Обычный fetch, НЕ fetchWithTimeout
// синка: та единственная обёртка — для данных, и она сама зовёт
// getAuthToken(), отсюда вышло бы зацикливание. Гард — общий сетевой
// (js/core/dom.js), таймаут свой: AUTH_TIMEOUT_MS = 30 с.
function authPost(url, body) {
  const guard = timeoutGuard(AUTH_TIMEOUT_MS);
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: guard.signal,
  }).finally(guard.cancel);
}

// Ответы обоих эндпоинтов сводятся к трём полям. signUp зовёт их
// idToken/refreshToken/expiresIn, обмен refresh-токена (securetoken) —
// id_token/refresh_token/expires_in: единая форма экономит ветвление выше.
function parseAuthResponse(data) {
  if (!data || typeof data !== 'object') return null;
  return {
    idToken: data.idToken || data.id_token || '',
    refreshToken: data.refreshToken || data.refresh_token || '',
    expiresIn: Number(data.expiresIn || data.expires_in) || 0,
  };
}

// Refresh-токен — расходник: не сохранился (квота, приватный режим) —
// в следующий раз просто заведём аккаунт заново, данные это не затрагивает.
function saveRefreshToken(refreshToken) {
  if (!refreshToken) return;
  try {
    localStorage.setItem(AUTH_REFRESH_KEY, refreshToken);
  } catch (e) {
    // сознательно глотаем: неудача сохранения не влияет на выдачу токена
  }
}

/* ---------- Постоянный аккаунт владельца ---------------------------------- */

// Запись владельца: сначала память модуля, потом localStorage. битый JSON или
// запись без uid — то же самое, что «владельца нет»: молчаливый возврат к
// анонимному режиму здесь безопаснее, чем падение каждого обмена.
function readOwnerRecord() {
  if (ownerAccount) return ownerAccount;
  let raw = null;
  try {
    raw = localStorage.getItem(AUTH_OWNER_KEY);
  } catch (e) {
    return null;
  }
  if (!raw) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.uid) return null;
  ownerAccount = { email: String(parsed.email || ''), uid: String(parsed.uid) };
  return ownerAccount;
}

// Кому показывать UID: Настройки пишут эту строку после входа, чтобы владелец
// мог перенести её в database.rules.json. null = приложение работает анонимно.
export function getOwnerAccount() {
  return readOwnerRecord();
}

// Вход постоянного аккаунта. Бросает Error с причиной — единственный вызов
// модуля, где неудача уходит наружу: её зовёт человек, нажавший «Войти».
// Пароль живёт только время этого вызова: ни в localStorage, ни в текст
// ошибки, ни в console.log он не попадает.
export async function ownerSignIn(email, password) {
  const login = String(email || '').trim();
  const secret = String(password || '');
  if (!login) throw new Error('Нужен email аккаунта владельца');
  if (!secret) throw new Error('Нужен пароль аккаунта владельца');
  if (!FIREBASE_WEB_API_KEY) {
    // Пустой ключ = «аутентификации нет». Причина для человека бывает две:
    // ключ правда не вписан в исходник (локальная копия) или браузер держит
    // СТАРУЮ версию этого модуля из кэша service worker — вход тогда падает
    // ровно с этой надписью при целом исходнике. Оба выхода названы, иначе
    // человек правит файл, который и так правильный.
    throw new Error('Ключ Firebase-проекта не задан. Обновите страницу (Ctrl+Shift+R) — ' +
      'старая версия модуля в кэше. Если не поможет, ключ вписывают в js/data/firebase-auth.js');
  }

  // Инвалидация обменов прошлой сессии — ДО network-вызова, после валидации
  // аргументов и ключа. Гонка «войти во время refresh»: getAuthToken() или
  // forceRefreshAuthToken() уже висят в сети со старым анонимным refresh-
  // токеном; без инкремента их опоздавший ответ проходил бы проверку
  // authSession !== sessionAtStart (сессия-то не менялась) и saveRefreshToken
  // записывал бы anon-r2 поверх владельческого owner-r, а authCache получал
  // бы старый idToken. Инкремент делает такую запись запрещённой: обмен,
  // начатый до входа, увидит чужое поколение и выбросит результат.
  // refreshInFlight = null: следующий forceRefreshAuthToken не должен делить
  // обещание с обменом, который мы только что объявили недействительным
  // (сам HTTP не отменяем — AbortController не вводим).
  refreshInFlight = null;
  authSession += 1;
  // Поколение сессии на момент старта входа — строго ПОСЛЕ инкремента:
  // проверка «выход во время входа» ниже должна ловить именно ownerSignOut
  // поверх нашего инкремента, а не собственную инвалидацию обменов.
  const sessionAtStart = authSession;

  const response = await authPost(
    'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + encodeURIComponent(FIREBASE_WEB_API_KEY),
    { email: login, password: secret, returnSecureToken: true },
  );

  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }
  const parsed = parseAuthResponse(data);
  // localId — UID аккаунта, он же то, что вшивается в правила. Ответ
  // signInWithPassword обязан его содержать: без него нечего сказать
  // владельцу про database.rules.json, поэтому битый ответ — отказ входа,
  // а не половина настроенной сессии.
  //
  // refreshToken обязателен по той же причине, но хитрее: без него в
  // AUTH_REFRESH_KEY остался бы СТАРЫЙ анонимный ключ, обмен ходил бы по нему,
  // а правила по uid отвечали бы 403 вечно — при видимом «входе выполнен».
  const uid = data && data.localId ? String(data.localId) : '';
  if (!response.ok || !parsed || !parsed.idToken || !parsed.refreshToken ||
      parsed.expiresIn <= 0 || !uid) {
    const reason = (data && data.error && data.error.message)
      ? data.error.message
      : 'ответ без idToken, refresh-токена или uid (HTTP ' + response.status + ')';
    throw new Error('Вход не принят: ' + reason);
  }

  // Пока вход ходил по сети, человек мог нажать «Выйти» (кнопки рядом).
  // Ответ, пришедший после выхода, сессию не устанавливает: ни записи в
  // хранилище, ни памяти модуля — наружу уходит отказ, который покажет тост.
  if (authSession !== sessionAtStart) {
    throw new Error('Вход отменён: устройство вышло из аккаунта');
  }
  ownerAccount = { email: login, uid: uid };
  try {
    localStorage.setItem(AUTH_OWNER_KEY, JSON.stringify(ownerAccount));
  } catch (e) {
    // Хранилище недоступно: до перезагрузки страницы запись живёт в памяти
    // модуля, после — приложение станет анонимным, и вход нужно повторить.
  }
  // Refresh-токен владельца приходит в ответе входа: с этой минуты устройство
  // перезаписывает анонимный ключ в AUTH_REFRESH_KEY и живёт по новому.
  saveRefreshToken(parsed.refreshToken);
  authCache = {
    token: parsed.idToken,
    expiresAt: Date.now() + (parsed.expiresIn - 300) * 1000,
  };
  // Пауза после прошлой неудачи не должна глушить только что купленный токен;
  // backoff временных 4xx и флаг «сессия истекла» — тоже с нуля: сессия живая
  authPausedUntil = 0;
  authBackoffMs = 0;
  authExpiredEmitted = false;
  // Второй инкремент — гонка «refresh во время входа». Первый инкремент
  // инвалидирует обмены, НАЧАТЫЕ до входа; но обмен, УСПЕВШИЙ стартовать в
  // network-фазе этого входа, берёт sessionAtStart уже НОВОГО поколения —
  // первый инкремент его не видит. Наращивание ПОСЛЕ записи владельческих
  // токенов делает проверку authSession !== sessionAtStart в
  // exchangeRefreshToken / requestFreshToken ложной для всех таких обменов:
  // их опоздавший ответ выбрасывается, а не затирает owner-r и authCache.
  // Два инкремента вместе закрывают оба направления гонки:
  //   1) «войти во время refresh» — старый обмен мёртв уже на старте входа;
  //   2) «refresh во время входа» — обмен, начатый в network-фазе, мёртв
  //      после записи владельческих токенов.
  // ownerSignOut поверх этих инкрементов работает как раньше: его +1
  // снова меняет поколение, и проверка «выход во время входа» выше
  // (sessionAtStart взят после первого инкремента) по-прежнему срабатывает.
  refreshInFlight = null;
  authSession += 1;
  return ownerAccount;
}

// Выход: стирается ВСЯ сессия. Оставить токен — значит оставить устройство
// ходить в базу чужим (владельческим) uid после того, как человек нажал
// «Выйти». Стираются три вещи:
//   1) запись владельца (AUTH_OWNER_KEY) и refresh-токен (AUTH_REFRESH_KEY) —
//      прямо, по именам;
//   2) память модуля: кэш id-токена (authCache), состояние входа (ownerAccount),
//      пауза, backoff временных 4xx и in-flight обмен — живой id-токен в
//      localStorage никогда не жил;
//   3) защитная зачистка пространства youplanner.fb.* — сессионные ключи,
//      которых этот код не знает (остались от другой версии приложения или
//      появятся в будущей), стираются тоже.
// Кроме того, наращивается authSession: обмены, начатые до выхода, выбросят
// свои опоздавшие ответы и не запишут свежую пару токенов в пустое хранилище.
export function ownerSignOut() {
  ownerAccount = null;
  authCache = null;
  authPausedUntil = 0;
  authBackoffMs = 0;
  refreshInFlight = null;
  authSession += 1;
  try {
    localStorage.removeItem(AUTH_OWNER_KEY);
    localStorage.removeItem(AUTH_REFRESH_KEY);
  } catch (e) {
    // глотаем: недоступное хранилище — то же самое, что стёртое
  }
  // Зачистка пространства сессии. Перебор — как в DOM Storage, назад: удаление
  // не должно сдвигать ещё не пройденные индексы. Хранилище без length/key()
  // (старые тестовые заглушки, нестандартные окружения) пропускает зачистку —
  // два известных ключа стёрты выше по именам.
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.indexOf('youplanner.fb.') === 0) localStorage.removeItem(key);
    }
  } catch (e) {
    // глотаем: недоступное хранилище — то же самое, что стёртое
  }
}

/* ---------- Автообновление протухшего ID-токена ---------------------------- */

// Принудительный разлогин: сессия доказанно мертва, и хранить её дальше —
// значит держать настройки с email и UID при неработающей синхронизации.
// ownerSignOut() стирает и запись владельца, и refresh-токен; событие
// рассказывает интерфейсу, что случилось (подписчик решает сам, что показать).
function forcedSignOut(reason) {
  ownerSignOut();
  // Параллельный фатальный 4xx в requestFreshToken мог уже эмитить «Сессия
  // истекла» в этой загрузке — второй тост не нужен, но выход остаётся.
  if (authExpiredEmitted) return;
  authExpiredEmitted = true;
  bus.emit('sync:auth-expired', { reason: reason });
}

// Один обмен refresh-токена на свежую пару токенов. Разрешается строкой
// нового idToken либо null («повторять запрос нечем»). null — не бросок:
// вызывающий здесь — обёртка данных, а не человек, и у неё уже есть
// честный отказ сервера, который и так уйдёт в sync:denied.
async function exchangeRefreshToken() {
  // Поколение сессии на момент старта обмена: сверяется перед записью (ниже).
  const sessionAtStart = authSession;
  let refreshToken = null;
  try {
    refreshToken = localStorage.getItem(AUTH_REFRESH_KEY);
  } catch (e) {
    refreshToken = null;
  }
  if (!refreshToken) return null; // сессии уже нет — разлогинены раньше

  let response = null;
  try {
    response = await authPost(
      'https://securetoken.googleapis.com/v1/token?key=' + encodeURIComponent(FIREBASE_WEB_API_KEY),
      { grant_type: 'refresh_token', refresh_token: refreshToken },
    );
  } catch (e) {
    // Сеть недоступна: смерть токена не доказана — сессию храним.
    // Выздоровевшая сеть вылечит обмен сама (следующий 401 повторит его).
    return null;
  }

  if (!response.ok) {
    // 4xx — сервер рассмотрел обмен и ОТКАЗАЛ: refresh-токен отозван,
    // просрочен или аккаунт выключен (INVALID_REFRESH_TOKEN, TOKEN_EXPIRED,
    // USER_DISABLED). Хранить его дальше значило бы умирать вечно — разлогин.
    // 5xx сюда не попадает: временный сбой сервера не доказывает смерть
    // токена (тот же принцип, что у 5xx-ветки requestFreshToken выше).
    if (response.status >= 400 && response.status < 500) {
      let reason = 'auth-сервер ответил ' + response.status;
      try {
        const data = await response.json();
        if (data && data.error && data.error.message) reason = data.error.message;
      } catch (e) {
        // тело отказа не обязано быть JSON'ом
      }
      // Опоздавший 4xx от обмена прошлой сессии НОВУЮ сессию не разлогинивает.
      // Успешный ответ уже сверяется с sessionAtStart (ниже); деструктивная
      // ветка обязана сверяться так же. Иначе мёртвый анонимный refresh,
      // получивший 400 уже после успешного входа, стирал бы только что
      // купленную владельческую сессию (forcedSignOut + sync:auth-expired).
      // Именно этот случай и есть мотив «Войти»: синк уже ловит 401, старый
      // обмен висит с мёртвым токеном, человек входит — и не должен быть
      // выкинут опоздавшим отказом этого обмена.
      if (authSession !== sessionAtStart) return null;
      if (!isFatalTokenError(response.status, reason)) {
        // Временный 4xx (429/403/408/неизвестный 400): смерть токена не
        // доказана — сессию храним. Бросок уходит в обёртку (дожим, без
        // sync:denied), пауза запрещает долбить сервер подряд.
        scheduleAuthBackoff();
        throw new Error(reason);
      }
      forcedSignOut(reason);
    }
    return null;
  }

  let parsed = null;
  try {
    parsed = parseAuthResponse(await response.json());
  } catch (e) {
    parsed = null;
  }
  if (!parsed || !parsed.idToken || parsed.expiresIn <= 0) return null;

  // Пока обмен ходил по сети, человек мог нажать «Выйти»: опоздавший ответ
  // не пишет пару токенов в пустое хранилище и не обслуживает запросы —
  // «разлогиненное» устройство остаётся разлогиненным (задача 3.1).
  if (authSession !== sessionAtStart) return null;

  // Новая пара токенов — на прежние места: refresh-токен в AUTH_REFRESH_KEY,
  // id-токен в кэш модуля. Пауза после прошлой неудачи не глушит свежий токен.
  saveRefreshToken(parsed.refreshToken);
  authCache = {
    token: parsed.idToken,
    expiresAt: Date.now() + (parsed.expiresIn - 300) * 1000,
  };
  authPausedUntil = 0;
  authBackoffMs = 0;
  return parsed.idToken;
}

// Единственная точка принудительного обмена. Зовётся обёрткой данных
// (fetchWithTimeout в js/sync/sync.js), когда сервер ответил 401 «токен
// просрочен». Параллельные вызовы возвращают одно и то же обещание: сколько
// бы запросов ни упёрлось в 401, securetoken платится одним POST'ом.
export function forceRefreshAuthToken() {
  if (!refreshInFlight) {
    refreshInFlight = exchangeRefreshToken().finally(function () {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

// Владельческое имя той же операции (ТЗ финального фикса 401): отдельная
// функция обновления токена, которую зовёт обёртка данных на 401. Таймаут
// здесь не синковский: authPost ходит с AUTH_TIMEOUT_MS = 30 с (не меньше
// заказанных 15 с) и не абортится обёрткой данных, а после неудачи обмена
// сеть-статус не доказывает смерть токена — сессию храним (см. выше).
// Параллельные вызовы делят один обмен (refreshInFlight выше).
export const refreshAuthToken = forceRefreshAuthToken;

// Есть ли в хранилище живой (пусть и не проверенный) refresh-токен. Зовётся
// обёрткой данных на 401 БЕЗ токена: запрос уехал в сеть из паузы после
// разового сбоя добычи, и ответ 401 на беззаголовочный запрос не отличить
// «токен просрочен» от «правил не пущен» — но при живом refresh-токене
// попытка обмена дешёвая и лечит ровно тот случай, когда владелец
// авторизован, а синк ходит без токена. false — сессии нет, лечить нечем.
export function hasSessionRefreshToken() {
  try {
    return !!localStorage.getItem(AUTH_REFRESH_KEY);
  } catch (e) {
    return false;
  }
}

// Явная ли смерть токена (сервер перечисляет её при отзыве/истечении/блоке).
function isFatalTokenError(status, message) {
  return status === 400 && FATAL_TOKEN_ERRORS.indexOf(message) !== -1;
}

// Временный 4xx: наращиваем паузу и бросаем. Бросок доходит до обёртки данных
// (exchangeRefreshToken) или до getAuthToken (requestFreshToken) — оба трактуют
// его как неудачу без стирания сессии и без sync:denied.
function scheduleAuthBackoff() {
  authBackoffMs = authBackoffMs === 0
    ? AUTH_BACKOFF_BASE_MS
    : Math.min(authBackoffMs * 2, AUTH_BACKOFF_MAX_MS);
  authPausedUntil = Date.now() + authBackoffMs;
  transientAuthFailure = true;
}

// Сессия владельца «мертва»: запись есть, но нет ни свежего кэша id-токена,
// ни refresh-ключа. Отличается от анонимного режима (записи нет): Настройки
// показывают поля входа с сохранённым email, а не «войдите» с нуля.
export function ownerSessionDead() {
  if (!readOwnerRecord()) return false;
  if (authCache && Date.now() < authCache.expiresAt) return false;
  return !hasSessionRefreshToken();
}

// «Сессия истекла» для интерфейса БЕЗ стирания записи владельца: человек
// видит причину и поля входа, email/UID остаются на месте (forcedSignOut,
// напротив, делает настоящий выход). Один раз за загрузку страницы.
function emitOwnerSessionExpired(reason) {
  if (authExpiredEmitted) return;
  authExpiredEmitted = true;
  bus.emit('sync:auth-expired', { reason: reason });
}

// Знакомому устройству — обмен refresh-токена, новому — signUp. Отдельная
// функция: повтор после отказа обмена зовёт её же, URL не дублируется.
function signUpPost() {  return authPost(
    'https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=' + encodeURIComponent(FIREBASE_WEB_API_KEY),
    { returnSecureToken: true },
  );
}

// Свежий токен из сети: обмен сохранённого refresh-токена либо заведение
// анонимного аккаунта signUp'ом. Бросает при любой неудаче — глотает
// getAuthToken() ниже.
async function requestFreshToken() {
  // Поколение сессии на момент старта: разлогин во время обмена запрещает
  // запись refresh-токена ниже (сам id-токен отбросит getAuthToken).
  const sessionAtStart = authSession;
  // Новый заход сбрасывает метку временного 4xx: она живёт ровно до конца
  // попытки (её ставит scheduleAuthBackoff), иначе висла бы до следующей.
  transientAuthFailure = false;
  const owner = readOwnerRecord();
  let refreshToken = null;
  try {
    refreshToken = localStorage.getItem(AUTH_REFRESH_KEY);
  } catch (e) {
    refreshToken = null;
  }

  let response;
  if (refreshToken) {
    response = await authPost(
      'https://securetoken.googleapis.com/v1/token?key=' + encodeURIComponent(FIREBASE_WEB_API_KEY),
      { grant_type: 'refresh_token', refresh_token: refreshToken },
    );
    if (!response.ok) {
      // Сервер отклонил обмен (400 INVALID_REFRESH_TOKEN): токен протух или
      // отозван, и хранить его дальше значило бы умирать вечно — синк без
      // токена не поднимался бы никогда. Ключ стирается, запрос повторяется
      // один раз свежим signUp'ом: заводится новый анонимный аккаунт, данные
      // это не затрагивает. Сетевой сбой сюда не попадает: бросок await выше
      // уходит в getAuthToken() до этой ветки, живой токен не стирается.
      // Стирать ключ вправе только 4xx — отказ САМОГО обмена: временный
      // сбой сервера (5xx) не доказывает смерть токена, и стирать живой
      // ключ после него нельзя — иначе минута серверной 503 заводила бы
      // устройству новый анонимный аккаунт (аудит 2026-10-31).
      if (response.status < 400 || response.status >= 500) {
        throw new Error('auth-сервер ответил ' + response.status);
      }
      // Причина отказа — для «явная смерть» против «временный 4xx». Тело читаем
      // здесь один раз; дальше по ветке оно больше не нужно.
      let reason = 'auth-сервер ответил ' + response.status;
      try {
        const data = await response.json();
        if (data && data.error && data.error.message) reason = data.error.message;
      } catch (e) {
        // тело отказа не обязано быть JSON'ом
      }
      if (!isFatalTokenError(response.status, reason)) {
        // Временный 4xx: живой refresh не стираем, signUp не заводим — пауза +
        // бросок, getAuthToken отдаст null и отложит повтор.
        scheduleAuthBackoff();
        throw new Error(reason);
      }
      // Опоздавший 4xx от обмена прошлой сессии (или ключ уже заменён):
      // текущий refresh не стирать и анонимный signUp не заводить. Иначе
      // старый мёртвый анонимный refresh, отказавший уже после входа,
      // стирал бы владельческий токен, а при owner ещё и бросал
      // «Сессия владельца потеряна» на живую сессию. Стирать вправе только
      // отказ обмена, который шёл по тому же ключу, что сейчас в хранилище,
      // и в той же сессии.
      let currentRefresh = null;
      try {
        currentRefresh = localStorage.getItem(AUTH_REFRESH_KEY);
      } catch (e) {
        currentRefresh = null;
      }
      if (authSession !== sessionAtStart || currentRefresh !== refreshToken) {
        throw new Error('Обмен отменён: сессия или refresh-токен сменились');
      }
      try {
        localStorage.removeItem(AUTH_REFRESH_KEY);
      } catch (e) {
        // глотаем: недоступное хранилище не мешает signUp-повтору
      }
      // В режиме владельца повторный signUp запрещён: новый анонимный uid
      // правила по auth.uid отвергли бы, и синхронизация пропала бы с видом
      // «работает, но пусто». Человек узнаёт о потере сессии из Настроек.
      if (owner) {
        emitOwnerSessionExpired(reason);
        throw new Error('Сессия владельца потеряна — нужно войти заново');
      }
      response = await signUpPost();
    }
  } else {
    if (owner) {
      emitOwnerSessionExpired('Нет сессии владельца');
      throw new Error('Нет сессии владельца — нужно войти в Настройках');
    }
    response = await signUpPost();
  }
  if (!response.ok) throw new Error('auth-сервер ответил ' + response.status);
  const parsed = parseAuthResponse(await response.json());
  if (!parsed || !parsed.idToken || parsed.expiresIn <= 0) {
    throw new Error('битый ответ: нет idToken или expiresIn');
  }
  // Разлогин во время обмена: refresh-токен опоздавшего ответа в хранилище
  // не пишется. Сам id-токен вернётся, но его отбросит getAuthToken.
  if (authSession !== sessionAtStart) return parsed;
  saveRefreshToken(parsed.refreshToken);
  authBackoffMs = 0;
  return parsed;
}

// Единственная точка добычи токена. Сеть платится раз в час жизни токена;
// всё остальное — кэш, пауза или пустой ключ, без единого запроса.
export async function getAuthToken() {
  if (!FIREBASE_WEB_API_KEY) {
    // Ключ не вписан: аутентификация выключена целиком, без сети
    return null;
  }
  if (authCache && Date.now() < authCache.expiresAt) {
    return authCache.token;
  }
  if (Date.now() < authPausedUntil) {
    // Недавно неудачно: сеть не дёргаем до конца паузы
    return null;
  }
  // Поколение сессии на момент старта: ответ, пришедший после ownerSignOut(),
  // в кэш не попадает (см. exchangeRefreshToken/requestFreshToken выше).
  const sessionAtStart = authSession;
  try {
    const parsed = await requestFreshToken();
    // Не «неудача аутентификации», а выход: без 5-минутной паузы — после
    // повторного входа токен должен добываться без оглядки на эту попытку.
    if (authSession !== sessionAtStart) return null;
    authCache = {
      token: parsed.idToken,
      // Запас 5 минут до заявленного истечения: токен обязан дожить до
      // прикладывания к запросу данных, а не истечь в пути
      expiresAt: Date.now() + (parsed.expiresIn - 300) * 1000,
    };
    return authCache.token;
  } catch (e) {
    // Причина — в консоль (в стиле [assistant]/[сеть]): наверх уходит только
    // null, синк сам продолжает без токена
    console.error('[firebase-auth] токен не получен:', e);
    // Пауза — только для той сессии, в которой обмен ходил: неудача старого
    // обмена (в том числе 4xx после успешного входа) не должна глушить сеть
    // на 5 минут уже новой владельческой сессии.
    // Временный 4xx уже поставил свой backoff (scheduleAuthBackoff) — не
    // перезатираем его фиксированными 5 минутами.
    if (authSession === sessionAtStart && !transientAuthFailure) {
      authPausedUntil = Date.now() + AUTH_PAUSE_MS;
    }
    return null;
  }
}
