import { bus } from '../core/bus.js';
import { ARCHIVE_KEY, loadArchive } from './archive.js';
import { FAST_KEY, loadFast, validFastHistory } from './fast.js';
import { loadHabits, pruneResolvedTombstones } from './habits.js';
import { normalizeHabitArchive } from './habit-archive.js';
import { PRAYER_KEY, loadPrayer } from './prayer.js';
import { MATRIX_STORAGE_KEY } from './matrix.js';
import { QAZA_LOG_KEY, QAZA_STORAGE_KEY, loadQaza, loadQazaLog, validQazaLogDate, validQazaLogEntries } from './qaza.js';
import { invalidateRecordsCache, loadRecords } from './records.js';
import { loadSchedule } from './schedule.js';
import { SLEEP_KEY, loadSleep, validSleepHistory } from './sleep.js';
import { SECTION_WRITE_TS_KEY, STORAGE_KEYS, loadPlannerEnvelope, sectionWriteTsJson } from './storage.js';
import { validCloudPrayer, validCloudQaza, validCloudSleep } from '../sync/core.js';
import { normalizePlannerV1 } from '../sync/merge.js';
import { planPlannerApply } from '../sync/sync.js';
import { SYNC_PENDING_KEY, loadSyncPending, hasData, validCloudArchive, validCloudRecords, validCloudSchedule } from '../sync/core.js';
import { rollbackStagedKeys } from '../core/storage.js';
// Версия формата резервной копии. Растёт, если меняется состав полей файла:
// версия 2 добавила раздел tasks, версия 3 — раздел prayer, версия 4 —
// время у привычки и уровень у записи версия 5 — раздел fast (§11x),
// версия 6 — раздел qazaLog (§5), 7 — раздел sleep, 8 — история сна (§11ab),
// 10 — раздел tasks снят, 11 — раздел schedule (§11ac),
// 12 — аддитивный узел plannerV1 (Матрица: entries/settings/tombstones с
// Lamport-версиями; outbox и привязка владельца в файл не пишутся).
// Разбор принимает два поколения: ровно текущую версию и ПРЕДЫДУЩУЮ (11) —
// импорт старой копии это миграция+merge, а не отказ: в v11 узла plannerV1
// нет, и отсутствующий узел не очищает текущий (ТЗ §1.4.6). Файлы будущих
// версий и все прочие отвергаются целиком.
export const BACKUP_VERSION = 12;
export const BACKUP_LEGACY_VERSION = 11;

// Что попадает в файл. Метка синхронизации и режим главного экрана — состояние
// устройства, а не данные, поэтому в копию не входят. Координат может не быть;
// тогда раздел уходит пустым объектом и читается по общим правилам.
export function buildBackup() {
  const backup = {
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    habits: loadHabits(),
    records: loadRecords(),
    qaza: loadQaza(),
    prayer: loadPrayer() || {},
    schedule: loadSchedule(),
  };

  // Счётчика уразы может не быть вовсе: отсутствие ключа — это первый запуск,
  // и записывать в файл нечего. Пустым объектом тут не отделаешься, как
  // у координат: разбор считает fast без remaining битым и отверг бы
  // собственную копию. Поэтому раздела просто нет — старые файлы и файлы
  // без счётчика читаются одинаково, и текущий счётчик они не трогают.
  const fast = loadFast();
  if (fast) backup.fast = fast;

  // Журнала выполнений может не быть по той же причине: ключа нет — заводить
  // нечего, а пустым объектом не отделаешься: разбор считает qazaLog без
  // since битым и отверг бы собственную копию.
  const qazaLog = loadQazaLog();
  if (qazaLog) backup.qazaLog = qazaLog;

  // Записи о сне может не быть по той же причине: ключа нет — заводить
  // нечего, а пустым объектом не отделаешься: разбор считает sleep без
  // bed, wake или fall битым и отверг бы собственную копию.
  const sleep = loadSleep();
  if (sleep) backup.sleep = sleep;

  // Архив — месячные сводки старше года (js/data/archive.js). Раздел
  // необязательный, как fast/qazaLog/sleep: архива нет — и раздела в файле
  // нет, читатели старых копий его просто пропустят. Формат файла от этого
  // не ломается, версия остаётся текущей.
  const archive = loadArchive();
  if (archive) backup.archive = archive;

  // plannerV1 (ТЗ §1.4.6): снимок области планирования вместе с его
  // tombstones. В файл уходит ТОЛЬКО snapshot: outbox — незавершённая
  // локальная очередь (её экспорт переносил бы чужие неподтверждённые
  // операции на другое устройство), actorId/ownerUid/lamport — состояние
  // и привязка устройства. Пустого снимка в файле не бывает: узел
  // добавляется только при наличии содержимого — «копия без plannerV1»
  // читается как «узла нет», а не как «всё удалено».
  const env = loadPlannerEnvelope();
  if (env && env.snapshot && (hasData(env.snapshot.entries) ||
      hasData(env.snapshot.settings) || hasData(env.snapshot.tombstones))) {
    backup.plannerV1 = env.snapshot;
  }

  return backup;
}
// Разбор файла копии. Возвращает данные или null, если файл не подходит:
// непонятный файл не должен затирать рабочие данные.
export function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
    // Копии старше предыдущего поколения (например, v10-файлы) и файлы
    // вообще без поля version отвергаются так же, как битые: раздел
    // schedule у них может отсутствовать целиком, и соединять поколения
    // формата нельзя. Версия 11 принимается как legacy: узла plannerV1 у
    // неё нет по определению, импорт такой копии не трогает планирование.
    // Файлы будущих версий — отказ: их содержимое текущий разбор не знает.
    if (data.version !== BACKUP_VERSION && data.version !== BACKUP_LEGACY_VERSION) return null;
  } catch (e) {
    return null;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!Array.isArray(data.habits)) return null;
  // Архивная пара нормализуется на границе: валидная сохраняется, повреждённая
  // снимается, привычка не теряется. Старые копии без полей читаются как есть.
  data.habits = data.habits.map(normalizeHabitArchive);
  // Записи проверяются тем же валидатором, что и облачный снимок:
  // ключи-не-даты и дни-не-объекты роняют разбор целиком. Иначе мусор
  // уехал бы в хранилище, а оттуда наверх (syncBody), и у ДРУГИХ устройств
  // validCloudRecords отвергал бы раздел records целиком, пока мусор в
  // ключах, — записи переставали бы съезжаться между устройствами.
  // Некалендарные даты ('2026-02-30') пропускаются и здесь, и в снимке:
  // импорт не строже синка.
  if (!validCloudRecords(data.records)) return null;
  // Раздел qaza необязателен, но если он есть — проверяется тем же доменным
  // валидатором, что и облачный снимок (validCloudQaza): версия схемы, курсор
  // в пределах очереди, ровно пять целых неотрицательных остатков, история
  // массивом. Раньше принимался любой объект: копия с `{}` или строкой в
  // remaining проходила разбор, applyBackup писал её в ключ, а loadQaza на
  // следующем чтении обнуляла остатки — импорт молча обнулял счётчик каза
  // (№74). Битый раздел — отказ всего файла до записи.
  if (data.qaza !== undefined && !validCloudQaza(data.qaza)) return null;
  // Старый раздел задач отвергает файл целиком, до применения любых данных.
  if (data.tasks !== undefined) return null;
  // Раздел prayer необязателен. Пустой объект — законная копия устройства
  // без заданных координат (buildBackup пишет {} при loadPrayer() === null).
  // Непустой раздел обязан проходить validCloudPrayer: координаты числами в
  // тех же пределах, что у loadPrayer, мазхаб и метод из своих списков.
  // Раньше сходил любой объект: {lat: 999} или строка вместо lng проходили
  // разбор, затирали рабочие координаты, и loadPrayer на следующем чтении
  // возвращала null — молитвы пропадали без объяснения (№74).
  if (data.prayer !== undefined) {
    if (!data.prayer || typeof data.prayer !== 'object' || Array.isArray(data.prayer)) return null;
    if (Object.keys(data.prayer).length > 0 && !validCloudPrayer(data.prayer)) return null;
  }
  // Раздел fast необязателен, но если он есть — проверяется целиком:
  // не объект, остаток не число и история не массив роняют разбор.
  // Так битый счётчик не подменит рабочий нулём или мусором.
  if (data.fast !== undefined &&
      (!data.fast || typeof data.fast !== 'object' || Array.isArray(data.fast))) return null;
  if (data.fast && (!Number.isFinite(data.fast.remaining) || data.fast.remaining < 0)) return null;
  if (data.fast && !Array.isArray(data.fast.history)) return null;
  // История чистится после проверок: битая запись внутри копии разбор
  // не роняет, а молча отбрасывается (§5, validFastHistory)
  if (data.fast) data.fast.history = validFastHistory(data.fast.history);

  // Раздел qazaLog необязателен, но если он есть — проверяется так же
  // целиком: не объект, since не дата и entries не массив роняют разбор.
  // Так битый журнал не подменит рабочий — пустым или мусором, который
  // при следующем чтении пропал бы вовсе (§5, loadQazaLog).
  if (data.qazaLog !== undefined &&
      (!data.qazaLog || typeof data.qazaLog !== 'object' ||
        Array.isArray(data.qazaLog))) return null;
  if (data.qazaLog && !validQazaLogDate(data.qazaLog.since)) return null;
  if (data.qazaLog && !Array.isArray(data.qazaLog.entries)) return null;
  // Записи чистятся после проверок: битая запись внутри entries разбор
  // не роняет, а молча отбрасывается (§5, validQazaLogEntries)
  if (data.qazaLog) data.qazaLog.entries = validQazaLogEntries(data.qazaLog.entries);

  // Раздел sleep необязателен, но если он есть — проверяется целиком:
  // не объект, bed или wake не в виде 'HH:MM' и fall не целое 0…120
  // роняют разбор. Так битая запись о сне не подменит рабочую (§5).
  // Раздел sleep необязателен, но если он есть — проверяется тем же валидатором,
  // что и облачный снимок (validCloudSleep, js/sync/core.js): четыре копии правил
  // расходились, и файл с history-absent проходил один путь, а снимок — другой (№75).
  // История чистится после проверки: битая запись внутри массива разбор не
  // роняет, а молча отбрасывается (§5, validSleepHistory).
  if (data.sleep !== undefined && !validCloudSleep(data.sleep)) return null;
  if (data.sleep && data.sleep.history) {
    data.sleep.history = validSleepHistory(data.sleep.history);
  }

  // Раздел archive необязателен; если он есть — проверяется формой
  // (validCloudArchive): сводки — производные данные, битый архив не должен
  // попадать в хранилище и подменять рабочий.
  if (data.archive !== undefined && !validCloudArchive(data.archive)) return null;

  // plannerV1 (ТЗ §1.4.6): необязательный узел — в v11 его нет по
  // определению. Сначала СТРУКТУРНАЯ проверка карт: битая форма карты
  // (не объект) — это битый файл, он отвергается целиком; нормализация же
  // чистит отдельные битые записи (и отбрасывает неизвестную версию).
  // Импорт работает с каноническим отсортированным снимком.
  if (data.plannerV1 !== undefined) {
    const node = data.plannerV1;
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    const maps = ['entries', 'settings', 'tombstones'];
    for (let i = 0; i < maps.length; i++) {
      const map = node[maps[i]];
      if (map !== undefined && (!map || typeof map !== 'object' || Array.isArray(map))) return null;
    }
    const normalized = normalizePlannerV1(node);
    if (!normalized.ok) return null;
    data.plannerV1 = normalized.snapshot;
  }

  return data;
}
// Замена локальных данных копией. Пишем в localStorage напрямую: saveHabits и
// saveQaza поставили бы по отправке на каждый ключ, а нужен один PUT на замену.
// Раздела qaza в файле может не быть — тогда очередь остаётся текущей.
//
// Применение устроено «всё или ничего», теми же тремя фазами, что и
// applyCloudData (js/sync/sync.js): parseBackup проверяет файл целиком ДО
// вызова, поэтому отдельной фазы валидации здесь нет — только сбор stage из
// уже провалидированных разделов, снимок прежнего состояния и запись с
// откатом. Раньше QuotaExceededError посреди записи оставлял смесь данных
// файла и устройства. Результат: true — копия применена целиком; false —
// хранилище отвергло запись, применение откачено целиком (события замены
// не эмитятся — менять было нечего, вызывающий видит false).
export function applyBackup(data) {
  // ── Фаза 1: сбор stage без записей. Разбор уже проверил снимок целиком,
  // поэтому условия здесь — только прежние «раздела в файле нет — ключ
  // не трогаем». Ключей на удаление нет: копия никогда не стирает разделы,
  // которых в ней нет, и выдумывать удаление здесь нельзя.
  const stage = [];
  stage.push({ key: STORAGE_KEYS.habits, value: JSON.stringify(data.habits) });
  stage.push({ key: STORAGE_KEYS.records, value: JSON.stringify(data.records) });
  if (data.qaza) stage.push({ key: QAZA_STORAGE_KEY, value: JSON.stringify(data.qaza) });
  if (data.prayer && typeof data.prayer === 'object' && !Array.isArray(data.prayer)) {
    stage.push({ key: PRAYER_KEY, value: JSON.stringify(data.prayer) });
  }
  // Счётчик уразы заменяется целиком, как очередь. Раздела в файле
  // нет — текущий счётчик остаётся: импорт его не стирает.
  if (data.fast && typeof data.fast === 'object' && !Array.isArray(data.fast)) {
    stage.push({ key: FAST_KEY, value: JSON.stringify(data.fast) });
  }
  // Журнал выполнений каза заменяется целиком, как счётчик уразы. Раздела
  // в файле нет — текущий журнал остаётся: импорт его не стирает.
  if (data.qazaLog && typeof data.qazaLog === 'object' &&
      !Array.isArray(data.qazaLog)) {
    stage.push({ key: QAZA_LOG_KEY, value: JSON.stringify(data.qazaLog) });
  }
  // Запись о сне заменяется целиком, как счётчик уразы. Раздела в файле
  // нет — текущая запись остаётся: импорт её не стирает.
  if (data.sleep && typeof data.sleep === 'object' &&
      !Array.isArray(data.sleep)) {
    stage.push({ key: SLEEP_KEY, value: JSON.stringify(data.sleep) });
  }
  // Расписание заменяется целиком, как запись о сне. validCloudSchedule —
  // та же проверка, что для снимка с сервера; раздела в файле нет —
  // текущее расписание остаётся: импорт его не стирает.
  if (data.schedule && validCloudSchedule(data.schedule)) {
    stage.push({ key: STORAGE_KEYS.schedule, value: JSON.stringify(data.schedule) });
  }
  // Архив заменяется целиком, как расписание: сводки производные. Раздела
  // в файле нет — текущий архив остаётся: импорт его не стирает.
  if (data.archive && validCloudArchive(data.archive)) {
    stage.push({ key: ARCHIVE_KEY, value: JSON.stringify(data.archive) });
  }
  // plannerV1 импортируется СЛИЯНИЕМ, а не заменой (ТЗ §1.4.6): merge
  // с текущим envelope (delete-wins проверяет mergePlannerV1 — старая
  // копия не воскрешает удалённые id), затем материализация списка
  // Матрицы. Оба ключа — часть одного stage: сбой записи откатывает и
  // их, и прежние разделы побайтно. Узла в файле нет — envelope цел.
  const plannerStage = planPlannerApply(data.plannerV1);
  if (plannerStage) {
    stage.push({ key: STORAGE_KEYS.plannerEnvelope, value: plannerStage.envValue });
    stage.push({ key: MATRIX_STORAGE_KEY, value: plannerStage.tasksValue });
  }

  // Метки записи восстановленных цельных разделов (P1-3, js/data/storage.js).
  // Импорт — действие пользователя «сейчас»: копия должна победить конверты
  // других устройств при следующей сверке, а не быть затёртой ими. Условия —
  // ровно те же, по которым разделы попали в stage выше. Запись карты — тем
  // же stage: откат импорта возвращает и метки.
  const writeTsUpdates = {};
  if (data.qaza) writeTsUpdates.qaza = Date.now();
  if (data.prayer && typeof data.prayer === 'object' && !Array.isArray(data.prayer)) {
    writeTsUpdates.prayer = Date.now();
  }
  if (data.fast && typeof data.fast === 'object' && !Array.isArray(data.fast)) {
    writeTsUpdates.fast = Date.now();
  }
  if (data.schedule && validCloudSchedule(data.schedule)) {
    writeTsUpdates.schedule = Date.now();
  }
  const writeTsJson = sectionWriteTsJson(writeTsUpdates);
  if (writeTsJson) stage.push({ key: SECTION_WRITE_TS_KEY, value: writeTsJson });

  // Импорт — локальная правка. Pending сохраняется атомарно с данными,
  // чтобы отказ записи откатывал и данные, и очередь отправки.
  const pending = loadSyncPending();
  const pendingKeys = {
    habits: STORAGE_KEYS.habits, records: STORAGE_KEYS.records,
    qaza: QAZA_STORAGE_KEY, prayer: PRAYER_KEY, fast: FAST_KEY,
    qazaLog: QAZA_LOG_KEY, sleep: SLEEP_KEY, schedule: STORAGE_KEYS.schedule,
  };
  for (const name of Object.keys(pendingKeys)) {
    if (stage.some(function (item) { return item.key === pendingKeys[name]; })) pending[name] = true;
  }
  stage.push({ key: SYNC_PENDING_KEY, value: JSON.stringify(pending) });

  // ── Фаза 2: снимок предыдущего состояния каждого ключа stage ──
  // Журнал — он же протокол отката: written отмечает уже записанные ключи
  // (только они подлежат откату), had — существовал ли ключ до записи
  // (стирать или восстанавливать).
  const appliedLog = [];
  for (let i = 0; i < stage.length; i++) {
    const previous = localStorage.getItem(stage[i].key);
    appliedLog.push({
      key: stage[i].key,
      value: stage[i].value,
      previous: previous,
      had: previous !== null,
      written: false,
    });
  }

  // ── Фаза 3: применение; первая ошибка — откат всего записанного ──
  for (let i = 0; i < appliedLog.length; i++) {
    try {
      localStorage.setItem(appliedLog[i].key, appliedLog[i].value);
    } catch (e) {
      // QuotaExceededError или любая другая ошибка записи: применённое
      // до сбоя откатывается целиком (см. rollbackStagedKeys)
      rollbackStagedKeys(appliedLog, 'applyBackup');
      // Тот же сигнал квоты, что у safeSetItem: подписчик storage:error
      // в app.js покажет тост. События замены (data:changed/data:replaced)
      // не эмитятся: данные не менялись, перерисовывать нечего
      bus.emit('storage:error');
      return false;
    }
    appliedLog[i].written = true;
    // Кэш записей сбрасывается сразу после записи раздела, как раньше:
    // при последующем откате кэш просто перечитает прежнюю строку
    if (appliedLog[i].key === STORAGE_KEYS.records) invalidateRecordsCache();
  }

  // Копия вернула привычки в список (аудит 2026-10-31): их надгробия,
  // оставшиеся от прошлых удалений, больше не отвечают за факт — без снятия
  // метки уезжали бы наверх при каждой отправке и блокировали бы привоз
  // этой привычки на других устройствах
  pruneResolvedTombstones();

  // Слой данных не трогает состояние интерфейса и рендеры: замена данных
  // целиком — событие data:replaced, подписчик в проводке обновит appState,
  // qazaState и перерисует экраны (как sync:applied у серверного снимка)
  bus.emit('data:changed');
  bus.emit('data:replaced');
  return true;
}
