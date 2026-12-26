import { bus } from '../core/bus.js';
import { addDays, toISODate } from '../core/dates.js';
import { safeSetItem } from '../core/storage.js';
import { loadPrayer, PRAYER_TZ, prayerTimes } from './prayer.js';
import { getRecord, setRecord } from './records.js';
// Встречный импорт: stats.js берёт отсюда QAZA_HABIT_ID, отсюда нужен
// qazaDoneOn — второго читателя поля h6 нет, дублировать его нельзя. Цикл
// безвреден: обе стороны зовут друг друга только внутри функций, и на
// загрузке модулей ни одна ещё не работает
import { qazaDoneOn } from './stats.js';
import { markSyncPending, normalizing, saveNormalized } from '../sync/core.js';
import { markSectionWritten } from './storage.js';
export const QAZA_STORAGE_KEY = 'youplanner.qaza';
// Привычка, которая показывает счётчик каза за день. Id из спеки трекера:
// дефолтные привычки имеют стабильные id h1…h12.
export const QAZA_HABIT_ID = 'h6';
// Дневная цель — ориентир, а не жёсткий лимит
export const QAZA_DAILY_GOAL = 3;
// Порядок обхода очереди: Фаджр → Зухр → Аср → Магриб → Иша → снова Фаджр
export const NAMAZ_ORDER = ['fajr', 'zuhr', 'asr', 'maghrib', 'isha'];
export const NAMAZ_LABELS = {
  fajr: 'Фаджр',
  zuhr: 'Зухр',
  asr: 'Аср',
  maghrib: 'Магриб',
  isha: 'Иша',
};
// Версия схемы состояния. 2 — стартовый курсор перестал быть жёстким нулём
// и задаётся вручную в блоке «Откуда продолжаем?».
// 3 — запись истории получила поле source (обычное выполнение или ручное добавление).
export const QAZA_VERSION = 3;
// Источник записи в истории. Ручные записи не считаются выполнением:
// они увеличивают остаток, но не счётчик каза за день.
export const QAZA_SOURCE_DONE = 'done';
export const QAZA_SOURCE_MANUAL = 'manual';
// Магриб (индекс 3) — откуда продолжается очередь при начальных данных:
// сегодня уже выполнены Фаджр, Магриб и Иша.
export const QAZA_DEFAULT_CURSOR = 3;
// Начальные данные: 1530 каза, по 306 на намаз. Сегодня уже выполнены
// Фаджр, Магриб и Иша, поэтому у них 305.
export const DEFAULT_QAZA = {
  version: QAZA_VERSION,
  cursor: QAZA_DEFAULT_CURSOR,
  remaining: { fajr: 305, zuhr: 306, asr: 306, maghrib: 305, isha: 305 },
  history: [],
};
// Ключ растущего журнала выполнений — сосед youplanner.qaza, но не его
// часть: там стек отмены за сегодня, здесь история на годы (§5).
export const QAZA_LOG_KEY = 'youplanner.qaza.log';
// Версия схемы журнала. 1 — записи с полем source, как у истории уразы (§5).
export const QAZA_LOG_VERSION = 1;
// Ключ-маркер битого состояния каза (аудит 2026-12-16, №48) — тот же механизм,
// что у записей (RECORDS_BROKEN_KEY, js/data/records.js): исходное битое
// значение как есть, живёт в localStorage до восстановления раздела из
// серверного снимка (js/sync/sync.js, syncBody); локальная запись и
// перезагрузка страницы его не сбрасывают.
export const QAZA_BROKEN_KEY = 'youplanner.qaza.broken';
// Память модуля — на случай, когда маркер не удалось записать (квота).
let qazaBroken = false;
function markQazaBroken(raw) {
  qazaBroken = true;
  try {
    localStorage.setItem(QAZA_BROKEN_KEY, String(raw));
  } catch (e) {
    // глотаем: признак остаётся в памяти до перезагрузки страницы
  }
}
export function qazaKeyBroken() {
  if (qazaBroken) return true;
  try {
    return localStorage.getItem(QAZA_BROKEN_KEY) !== null;
  } catch (e) {
    return false;
  }
}
export function qazaClearBroken() {
  qazaBroken = false;
  try {
    localStorage.removeItem(QAZA_BROKEN_KEY);
  } catch (e) {
    // глотаем: недоступное хранилище — то же самое, что стёртое
  }
}

// Копия состояния каза с проверкой типов. Возвращает новые объекты,
// чтобы правки никогда не задели константу DEFAULT_QAZA.
export function copyQaza(source) {
  const remaining = {};
  for (let i = 0; i < NAMAZ_ORDER.length; i++) {
    const key = NAMAZ_ORDER[i];
    const value = source && source.remaining ? source.remaining[key] : undefined;
    remaining[key] = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  }

  const history = [];
  if (source && Array.isArray(source.history)) {
    for (let i = 0; i < source.history.length; i++) {
      const entry = source.history[i];
      if (entry && NAMAZ_ORDER.indexOf(entry.namaz) !== -1 &&
          typeof entry.date === 'string') {
        history.push({
          namaz: entry.namaz,
          date: entry.date,
          // Записи версий 1–2 поля не имеют: они все были выполнениями
          source: entry.source === QAZA_SOURCE_MANUAL ? QAZA_SOURCE_MANUAL : QAZA_SOURCE_DONE,
        });
      }
    }
  }

  let cursor = source && Number.isInteger(source.cursor) ? source.cursor : 0;
  if (cursor < 0 || cursor >= NAMAZ_ORDER.length) cursor = 0;

  return { version: QAZA_VERSION, cursor: cursor, remaining: remaining, history: history };
}
// Следующий по кругу индекс с ненулевым остатком. Поиск начинается с from + 1,
// сам from не проверяется. Если ненулевых нет вовсе — возвращается from.
export function nextQazaIndex(qaza, from) {
  const total = NAMAZ_ORDER.length;
  for (let step = 1; step <= total; step++) {
    const index = (from + step) % total;
    if (qaza.remaining[NAMAZ_ORDER[index]] > 0) return index;
  }
  return from;
}
// Инвариант очереди: курсор обязан указывать на намаз с остатком > 0.
// Если остаток на текущем стал нулём, курсор сдвигается к следующему
// ненулевому по кругу; при полностью пустой очереди остаётся на месте.
export function normalizeQazaCursor(qaza) {
  if (qaza.remaining[NAMAZ_ORDER[qaza.cursor]] === 0) {
    qaza.cursor = nextQazaIndex(qaza, qaza.cursor);
  }
}
// План на сегодня: до трёх намазов по кругу от курсора, нулевые пропускаются.
// Нигде не сохраняется — считается заново на каждый рендер.
export function getQazaPlan(qaza) {
  const total = NAMAZ_ORDER.length;
  const plan = [];
  for (let step = 0; step < total && plan.length < QAZA_DAILY_GOAL; step++) {
    const index = (qaza.cursor + step) % total;
    if (qaza.remaining[NAMAZ_ORDER[index]] > 0) plan.push(index);
  }
  return plan;
}
// Сумма остатков по всем пяти намазам
export function qazaTotalRemaining(qaza) {
  let sum = 0;
  for (let i = 0; i < NAMAZ_ORDER.length; i++) {
    sum += qaza.remaining[NAMAZ_ORDER[i]];
  }
  return sum;
}
// Состояние каза. Отсутствие ключа — первый запуск: начальные данные
// пишутся сразу (init кладёт стартовую очередь до первого показа, пустой
// сервер заполняется своей копией). Битый JSON — другое дело: запись дефолта
// поверх него цементировала бы дефолт и сбрасывала счётчик лет накоплений.
// Политика loadFast (js/data/fast.js): чтение ничего не пишет, свежий
// дефолт возвращается как временное состояние (UI работает), а валидный
// облачный раздел при следующей сверке перезапишет битый ключ
// (applyCloudData, js/sync/sync.js). История обрезается до сегодняшнего
// дня: стек нужен только для отмены, поэтому он не растёт бесконечно.
export function loadQaza(skipSave = false) {
  // День каза: до Фаджра это ещё вчера, поэтому и журнал хранит вчерашние
  // записи — иначе выполнение, сделанное ночью, нечем было бы отменить (§7)
  const today = kazaDayFor(new Date());

  let raw = null;
  try {
    raw = localStorage.getItem(QAZA_STORAGE_KEY);
  } catch (e) {
    raw = null;   // хранилище недоступно — живём как при первом запуске
  }

  // Нет ключа — первый запуск: дефолт пишется, это не временное состояние
  if (!raw) {
    const fresh = copyQaza(DEFAULT_QAZA);
    if (!skipSave) {
      saveNormalized(function () { saveQaza(fresh); });
    }
    return fresh;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    parsed = null;   // битый JSON — ниже вернётся временный дефолт
  }

  // Битые данные (не распарсилось, не объект или массив): хранилище не трогаем,
  // данные важнее дефолта, и отмечаем ключ маркером (qazaKeyBroken) —
  // восстановление делает syncBody. Массив прежде проходил проверку «объект»:
  // copyQaza разбирал его в нули, и запись нормализации ниже клала нули
  // поверх ключа (№48).
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    markQazaBroken(raw);
    return copyQaza(DEFAULT_QAZA);
  }

  const qaza = copyQaza(parsed);

  // Состояние прежней версии ставило стартовый курсор на Фаджр, который уже
  // выполнен. Правим только нетронутую очередь: если выполнения есть, курсор
  // осмысленный и трогать его нельзя.
  if (parsed.version === 1 && qaza.history.length === 0) {
    qaza.cursor = QAZA_DEFAULT_CURSOR;
  }

  qaza.history = qaza.history.filter(function (entry) {
    return entry.date === today;
  });

  // Курсор обязан указывать на намаз с остатком > 0
  normalizeQazaCursor(qaza);

  // Запись только при фактическом изменении: нормализация на старте обычно
  // ничего не меняет, а перезапись стоит сериализации раздела, записи в
  // localStorage и события data:changed (аудит 2026-12-13).
  if (!skipSave) {
    const next = JSON.stringify(qaza);
    if (next !== raw) saveNormalized(function () { saveQaza(qaza); });
  }
  return qaza;
}
export function saveQaza(qaza) {
  if (!safeSetItem(QAZA_STORAGE_KEY, JSON.stringify(qaza))) return false;
  // Метка записи для конвертов LWW (P1-3, js/data/storage.js): правка
  // пользователя делает раздел свежее. Нормализующая запись при чтении
  // (loadQaza переписывает состояние под saveNormalized на каждом старте) —
  // не правка: двигай она метку, время записи подменялось бы временем
  // чтения/публикации, и сравнение конвертов теряло бы смысл.
  if (!normalizing) {
    markSectionWritten('qaza');
    markSyncPending('qaza');
  }
  bus.emit('data:changed');
  return true;
}
// Календарный день 'YYYY-MM-DD' — и у since, и у даты записи
export function validQazaLogDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}
// Чистка записей журнала. Правило то же, что у истории уразы
// (validFastHistory, §5): элемент годится, если это объект с датой
// 'YYYY-MM-DD', известным намазом и известным источником. Битые записи
// отбрасываются молча: журнал растёт годами, и одна испорченная строка
// не должна ронять статистику
export function validQazaLogEntries(entries) {
  if (!Array.isArray(entries)) return [];

  return entries.filter(function (item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    if (!validQazaLogDate(item.date)) return false;
    if (NAMAZ_ORDER.indexOf(item.namaz) === -1) return false;
    return item.source === QAZA_SOURCE_DONE || item.source === QAZA_SOURCE_MANUAL;
  });
}
// Чтение журнала. null — признак «журнала нет»: нет ключа, битый JSON,
// не объект (или восстановить нечего — ниже). Битое поле журнал не сбрасывает:
// since не дата — берём самую раннюю валидную запись (как при заводе журнала
// первой отметкой, appendQazaLog), entries не массив — читаем как пустой.
// Записи при чтении чистятся, а не отклоняются: из-за одной битой строки
// журнал не теряется (§5). Как loadFast(), ничего не пишет.
export function loadQazaLog() {
  try {
    const raw = localStorage.getItem(QAZA_LOG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    const entries = validQazaLogEntries(parsed.entries);
    let since = validQazaLogDate(parsed.since) ? parsed.since : null;

    // Битый since восстанавливаем по самой ранней валидной записи: за дни
    // до неё статистика всё равно читает h6 (§5). Восстановить не из чего —
    // журнал пуст, «журнала нет»: null.
    if (since === null) {
      for (let i = 0; i < entries.length; i++) {
        if (since === null || entries[i].date < since) since = entries[i].date;
      }
      if (since === null) return null;
    }

    return {
      version: QAZA_LOG_VERSION,
      since: since,
      entries: entries,
    };
  } catch (e) {
    return null;
  }
}
// Запись ключа. Журнал не чистится по датам и не обрезается: ограничения
// размера нет, как у истории уразы (§5).
function saveQazaLog(log) {
  // Контракт boolean, как у отказа хранилища ниже: невалидный журнал — false
  if (!log || !validQazaLogDate(log.since)) return false;

  if (!safeSetItem(QAZA_LOG_KEY, JSON.stringify({
    version: QAZA_LOG_VERSION,
    since: log.since,
    entries: Array.isArray(log.entries) ? log.entries : [],
  }))) return false;
  if (!normalizing) markSyncPending('qazaLog');
  bus.emit('data:changed');
  return true;
}
// Состояние ключа журнала для записи (§19): «ключа нет» — первый запуск,
// журнал правомерно заводится с нуля; «ключ нечитаем» — битый JSON, не
// объект или нечего восстановить, и перезаписывать его нельзя: старая
// история пропадёт навсегда. Хранилище недоступно — живём как при первом запуске:
// запись и так упадёт на safeSetItem.
function qazaLogKeyMissing() {
  let raw = null;
  try {
    raw = localStorage.getItem(QAZA_LOG_KEY);
  } catch (e) {
    return true;
  }
  if (raw === null) return true;
  return loadQazaLog() !== null;
}
// Одно событие в журнал. Журнала нет — он заводится с since по дате первой
// записи: за дни до него статистика читает h6, за неё и позже — журнал (§5).
// Ключ при этом есть, но нечитаем (§19) — запись блокируется: старый append
// начинал новый журнал и стирал повреждённый, унося историю без следа.
export function appendQazaLog(namaz, date, source) {
  if (NAMAZ_ORDER.indexOf(namaz) === -1) return false;
  if (source !== QAZA_SOURCE_DONE && source !== QAZA_SOURCE_MANUAL) return false;
  if (!validQazaLogDate(date)) return false;

  if (!qazaLogKeyMissing()) return false;

  const log = loadQazaLog() ||
    { version: QAZA_LOG_VERSION, since: date, entries: [] };
  log.entries.push({ date: date, namaz: namaz, source: source });
  if (!saveQazaLog(log)) return false;
  return true;
}
// Снятие последней подходящей записи. Отмена в очереди (§6.4) снимает
// и запись журнала: иначе отменённое выполнение навсегда осталось бы
// в статистике дня. Ищется с конца — тем же порядком, каким записи
// добавлялись. Журнала нет или записи в нём нет (она старше since) —
// ничего не делается.
export function dropLastQazaLog(namaz, date, source) {
  const log = loadQazaLog();
  // Журнала или подходящей записи нет — снимать нечего, это не ошибка записи.
  if (!log) return true;

  for (let i = log.entries.length - 1; i >= 0; i--) {
    const entry = log.entries[i];
    if (entry.date === date && entry.namaz === namaz && entry.source === source) {
      log.entries.splice(i, 1);
      if (!saveQazaLog(log)) return false;
      return true;
    }
  }
  return true;
}
// Выполнения каза по дням из журнала: одна запись — один выполненный намаз.
// Ручные добавления пропусков не считаются: намаз не выполнен, а вспомнен
// (§6.6). Возвращается карта «день → число», а не поиск по журналу на каждый
// день периода: на окне в 365 дней это был бы квадрат (§11y)
export function qazaLogDoneByDay(log) {
  const byDay = {};
  if (!log || !Array.isArray(log.entries)) return byDay;

  for (let i = 0; i < log.entries.length; i++) {
    const entry = log.entries[i];
    if (entry.source === QAZA_SOURCE_MANUAL) continue;
    byDay[entry.date] = (byDay[entry.date] || 0) + 1;
  }
  return byDay;
}
// Сколько каза выполнено в указанный день. Считается по журналу, а не по длине
// стека: если страница открыта через полночь, в журнале остаются записи прошлого
// дня, и длина стека дала бы завышенный счётчик.
// Ручные добавления пропусков в счётчик не входят: намаз не выполнен, а вспомнен.
function qazaDoneCount(qaza, date) {
  let count = 0;
  for (let i = 0; i < qaza.history.length; i++) {
    const entry = qaza.history[i];
    if (entry.date === date && entry.source !== QAZA_SOURCE_MANUAL) count += 1;
  }
  return count;
}
// Счётчик h6 за день для записи в records (№21). Канонический свидетель дня —
// журнал выполнений youplanner.qaza.log: статистика читает его для дней с
// since, а история каза — только локальный стек отмены, который может
// отставать от журнала (второе устройство, неотправленная правка раздела).
// Ручные добавления не считаются (qazaLogDoneByDay их уже отбрасывает).
// Журнала нет вовсе (день до его заведения) — остаётся локальная история.
function qazaDoneForH6(qaza, date) {
  const log = loadQazaLog();
  if (log) return qazaLogDoneByDay(log)[date] || 0;
  return qazaDoneCount(qaza, date);
}
// Каза за каждый день периода и сумма за период (§5). Правило источника за
// день — «журнал с since, до него поле h6 записей» — раньше жило только
// в отрисовке статистики, но это правило хранилища, а не разметки: view
// не должен знать про log.since, иначе следующая цифра на другом экране
// посчитала бы день по-другому. values[i] отвечает dates[i]: день с since
// и позже читается из журнала (qazaLogDoneByDay уже отфильтровала ручные
// добавления пропусков), раньше — qazaDoneOn по готовому снимку записей.
// Журнала нет — все дни из записей, как до заведения журнала. total —
// сумма значений: «Выполнено за период» и средний темп считают те же числа,
// что и график
export function qazaDayCounts(records, log, dates) {
  const values = [];
  if (!Array.isArray(dates)) return { values: values, total: 0 };

  const logDone = qazaLogDoneByDay(log);
  let total = 0;
  for (let i = 0; i < dates.length; i++) {
    const count = log && dates[i] >= log.since
      ? (logDone[dates[i]] || 0)
      : qazaDoneOn(records, dates[i]);
    values.push(count);
    total += count;
  }
  return { values: values, total: total };
}
// Полночь UTC+3 указанной даты расписания 'YYYY-MM-DD' в миллисекундах эпохи.
// PRAYER_TZ — пояс расписания prayerTimes(), а не пояс устройства: с ним
// времена намазов считаются от полуночи UTC+3, а граница дня каза ниже
// пересчитывается в локальный пояс устройства (№20).
function utc3MidnightMs(iso) {
  const parts = String(iso).split('-');
  return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])) -
    PRAYER_TZ * 3600000;
}
// Момент Фаджра (мс эпохи) для даты расписания UTC+3. Координат нет или
// расчёт не удался (в том числе за полярным кругом, где Фаджр приходит null) —
// 05:00 UTC+3. Number.isFinite, а не isFinite: isFinite(null) истинно и дал бы
// границу 00:00.
function fajrMsForScheduleDate(iso, prayer) {
  const FALLBACK = 5 * 60;
  if (prayer) {
    try {
      const times = prayerTimes(iso, prayer.lat, prayer.lng,
        prayer.madhhab, prayer.method);
      if (times && Number.isFinite(times.fajr)) {
        return utc3MidnightMs(iso) + times.fajr * 60000;
      }
    } catch (e) {
      // расчёт не удался — ниже fallback
    }
  }
  return utc3MidnightMs(iso) + FALLBACK * 60000;
}
// Момент Фаджра (мс эпохи), приходящийся на локальную календарную дату
// устройства localIso. Дата расписания UTC+3 может отличаться от локальной на
// сутки в поясах западнее UTC-2, поэтому проверяются соседние сутки и берётся
// та, чей Фаджр действительно попадает на localIso.
function fajrMsOnLocalDate(now, localIso, prayer) {
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  for (let shift = -1; shift <= 1; shift++) {
    const iso = toISODate(addDays(base, shift));
    const ms = fajrMsForScheduleDate(iso, prayer);
    if (toISODate(new Date(ms)) === localIso) return ms;
  }
  // На практике недостижимо (Фаджр отстоит от полуночи на часы, а не на
  // сутки); на всякий случай — полночь локальной даты плюс 05:00 локально.
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 5, 0, 0, 0).getTime();
}
// Выполнение текущего намаза: остаток уменьшается, курсор сдвигается дальше.
// Счётчик каза за сегодня пишется в youplanner.records как привычка h6 —
// это единственное место, откуда его читают прогресс-круги таблицы.
// Начало дня каза в минутах от локальной полуночи устройства (§5): намаз,
// сделанный до Фаджра, относится к предыдущему дню. Фаджр берётся из
// prayerTimes() по текущим координатам и пересчитывается в текущий часовой
// пояс устройства; координат нет или расчёт не удался — 05:00 UTC+3, тоже
// пересчитанные в локальный пояс (№20: раньше граница сверялась по UTC+3, а
// ключ дня брался локальный, и вне UTC+3 день каза сдвигался).
export function kazaDayBoundary(now) {
  const localIso = toISODate(now);
  const prayer = loadPrayer();
  const ms = fajrMsOnLocalDate(now, localIso, prayer);
  const local = new Date(ms);
  return local.getHours() * 60 + local.getMinutes() +
    local.getSeconds() / 60 + local.getMilliseconds() / 60000;
}
// День, к которому относится выполнение каза прямо сейчас. До Фаджра это
// вчерашний день: ночью человек завершает вчерашний намаз, а не сегодняшний.
// И граница, и ключ дня — в текущем часовом поясе устройства: ключ берётся
// общим toISODate (локальные компоненты), граница — локальным моментом Фаджра
// (kazaDayBoundary). Сравнение по моменту эпохи, без потери долей минуты.
export function kazaDayFor(now) {
  const local = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const localIso = toISODate(local);
  const prayer = loadPrayer();
  const boundaryMs = fajrMsOnLocalDate(now, localIso, prayer);
  return now.getTime() >= boundaryMs
    ? localIso
    : toISODate(addDays(local, -1));
}
export function markQazaDone(qaza, today) {
  const key = NAMAZ_ORDER[qaza.cursor];
  if (!key || qaza.remaining[key] <= 0) return false;

  const snapshot = JSON.parse(JSON.stringify(qaza));
  const previousRecord = getRecord(today, QAZA_HABIT_ID);
  let logAppended = false;
  let recordWritten = false;

  function rollback() {
    Object.keys(qaza).forEach(function (field) { delete qaza[field]; });
    Object.assign(qaza, snapshot);
    // Уже успевшие записаться изменения откатываются в обратном порядке.
    if (recordWritten) setRecord(today, QAZA_HABIT_ID, previousRecord);
    if (logAppended) dropLastQazaLog(key, today, QAZA_SOURCE_DONE);
  }

  qaza.remaining[key] -= 1;
  qaza.history.push({ namaz: key, date: today, source: QAZA_SOURCE_DONE });

  if (!appendQazaLog(key, today, QAZA_SOURCE_DONE)) {
    rollback();
    return false;
  }
  logAppended = true;

  if (!setRecord(today, QAZA_HABIT_ID, qazaDoneForH6(qaza, today))) {
    rollback();
    return false;
  }
  recordWritten = true;

  qaza.cursor = nextQazaIndex(qaza, qaza.cursor);
  if (!saveQaza(qaza)) {
    rollback();
    return false;
  }
  return true;
}
// Ручное добавление пропущенного намаза: «вспомнил, что не сделал».
// Остаток растёт, а счётчик дня и курсор очереди остаются на месте —
// очередь продолжается с того намаза, на котором стояла.
export function addMissedQaza(qaza, key, today) {
  if (NAMAZ_ORDER.indexOf(key) === -1) return false;

  const snapshot = JSON.parse(JSON.stringify(qaza));
  const previousRecord = getRecord(today, QAZA_HABIT_ID);
  let logAppended = false;
  // Ручное добавление счётчик дня не записывает, поэтому флаг всегда false:
  // он нужен откату, чтобы не трогать запись, которой операция не касалась.
  let recordWritten = false;

  function rollback() {
    Object.keys(qaza).forEach(function (field) { delete qaza[field]; });
    Object.assign(qaza, snapshot);
    // Уже успевшие записаться изменения откатываются в обратном порядке.
    if (recordWritten) setRecord(today, QAZA_HABIT_ID, previousRecord);
    if (logAppended) dropLastQazaLog(key, today, QAZA_SOURCE_MANUAL);
  }

  qaza.remaining[key] += 1;
  qaza.history.push({ namaz: key, date: today, source: QAZA_SOURCE_MANUAL });

  if (!appendQazaLog(key, today, QAZA_SOURCE_MANUAL)) {
    rollback();
    return false;
  }
  logAppended = true;

  // Если очередь была исчерпана, курсор стоял на нулевом остатке.
  // Возвращаем инвариант «курсор указывает на намаз с остатком > 0».
  normalizeQazaCursor(qaza);

  if (!saveQaza(qaza)) {
    rollback();
    return false;
  }
  return true;
}
// Отмена последней записи за сегодня. Отменять вчерашнее нельзя,
// поэтому при пустой или вчерашней истории функция ничего не делает.
// Откат ручного добавления возвращает только остаток: курсор оно не двигало,
// а счётчик дня его не учитывал.
// Запись журнала снимается вместе со стековой: журнал — второй свидетель
// того же события, и без снятия отменённое выполнение осталось бы в статистике
// дня навсегда (§5).
export function undoQazaDone(qaza, today) {
  if (qaza.history.length === 0) return false;

  const last = qaza.history[qaza.history.length - 1];
  if (last.date !== today) return false;

  const snapshot = JSON.parse(JSON.stringify(qaza));
  const previousRecord = getRecord(today, QAZA_HABIT_ID);
  const logBefore = loadQazaLog();
  const logHadEntry = !!logBefore && logBefore.entries.some(function (entry) {
    return entry.date === last.date && entry.namaz === last.namaz &&
      entry.source === last.source;
  });
  let logDropped = false;
  let recordWritten = false;

  function rollback() {
    Object.keys(qaza).forEach(function (field) { delete qaza[field]; });
    Object.assign(qaza, snapshot);
    // Уже успевшие записаться изменения откатываются в обратном порядке.
    if (recordWritten) setRecord(today, QAZA_HABIT_ID, previousRecord);
    if (logDropped) appendQazaLog(last.namaz, last.date, last.source);
  }

  qaza.history.pop();
  if (!dropLastQazaLog(last.namaz, last.date, last.source)) {
    rollback();
    return false;
  }
  // dropLastQazaLog возвращает true и когда снимать было нечего: откатывать
  // потом нужно только реально снятую запись.
  logDropped = logHadEntry;

  if (last.source === QAZA_SOURCE_MANUAL) {
    // Ручное добавление остаток увеличивало — откат его уменьшает.
    // Курсора и счётчика дня оно не касалось, значит и здесь они на месте.
    if (qaza.remaining[last.namaz] !== undefined) qaza.remaining[last.namaz] -= 1;
  } else {
    qaza.remaining[last.namaz] += 1;

    qaza.cursor = NAMAZ_ORDER.indexOf(last.namaz);
    if (qaza.cursor < 0) qaza.cursor = 0;

    // Ноль записывается как значимое значение, а не как удаление записи
    if (!setRecord(today, QAZA_HABIT_ID, qazaDoneForH6(qaza, today))) {
      rollback();
      return false;
    }
    recordWritten = true;
  }

  // Курсор не должен указывать на намаз с нулевым остатком
  normalizeQazaCursor(qaza);

  if (!saveQaza(qaza)) {
    rollback();
    return false;
  }
  return true;
}

// Накладывает отметки, сделанные при битом ключе, на серверное состояние каза
// (аудит 2026-12-16, №48; решение владельца: воспроизвести, а не отбросить —
// иначе в журнале и счётчике дня остались бы следы отметки, которой нет).
// Пока ключ был битым, отметки шли от стартовой очереди, и их остатки ни о
// чём не говорят; говорит сама история за сегодня — она и переносится.
// Те же переходы, что markQazaDone и addMissedQaza, но без записей в журнал и
// записи: они сделаны в момент отметки. Выполнение уменьшает остаток (не ниже
// нуля: на сервере этот намаз мог быть исчерпан) и сдвигает курсор дальше по
// кругу; ручное добавление растит остаток и курсор не трогает. Возвращает
// новую копию: серверное состояние не мутируется.
export function replayQazaMarks(base, marks) {
  const qaza = copyQaza(base);
  const list = Array.isArray(marks) ? marks : [];
  for (let i = 0; i < list.length; i++) {
    const mark = list[i];
    if (!mark || NAMAZ_ORDER.indexOf(mark.namaz) === -1 || typeof mark.date !== 'string') continue;
    const key = mark.namaz;
    const manual = mark.source === QAZA_SOURCE_MANUAL;
    qaza.remaining[key] = manual
      ? qaza.remaining[key] + 1
      : Math.max(0, qaza.remaining[key] - 1);
    qaza.history.push({
      namaz: key,
      date: mark.date,
      source: manual ? QAZA_SOURCE_MANUAL : QAZA_SOURCE_DONE,
    });
    if (manual) {
      // Если очередь была исчерпана, курсор стоял на нулевом остатке
      normalizeQazaCursor(qaza);
    } else {
      qaza.cursor = nextQazaIndex(qaza, NAMAZ_ORDER.indexOf(key));
    }
  }
  // Курсор не должен указывать на намаз с нулевым остатком
  normalizeQazaCursor(qaza);
  return qaza;
}
// Пересчёт счётчика дня (h6) после наложения битого журнала на серверную
// очередь (js/sync/sync.js, recoverBrokenSections). Дни берутся только из
// НЕручных отметок: ровно их писали markQazaDone/undoQazaDone; ручные пропуски
// счётчик не трогают. Мутирует переданный объект записей и возвращает число
// дней, которым значение h6 обновилось.
export function recomputeQazaH6(records, qaza, marks) {
  if (!records) return 0;
  const dates = [];
  const list = Array.isArray(marks) ? marks : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || m.source === QAZA_SOURCE_MANUAL) continue;
    if (typeof m.date === 'string' && dates.indexOf(m.date) === -1) dates.push(m.date);
  }
  for (let i = 0; i < dates.length; i++) {
    const d = dates[i];
    records[d] = records[d] || {};
    records[d][QAZA_HABIT_ID] = qazaDoneCount(qaza, d);
  }
  return dates.length;
}
