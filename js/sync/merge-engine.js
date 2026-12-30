// Применение слитого снимка — гонка двух устройств (см. syncToCloudNow).
// Перенесено из sync.js (applyMergedFromCloud, mergeSectionKey) без смены
// поведения: хардкод заменён лупом по дескрипторам CLOUD_SECTIONS
// (js/sync/sections.js — матрица АДР §2). Те же три фазы, что у
// applyCloudData: сбор stage без записей, снимок прежнего состояния,
// запись с откатом — фаза записи целиком в writeStaged (apply-engine.js,
// он же эмитит storage:error на отказе записи). Разделы, которые слияние
// не меняло, не пишутся вовсе: sync:applied и перерисовка — только на
// реальные изменения. Пишем прямо в хранилище: saveX поставили бы отправку
// на каждый раздел, а здесь вся порция уезжает текущим PUT.
//
// Ключ хранилища для раздела слияния читается из дескриптора (row.key);
// null — раздел без своего ключа (таких в слитом снимке быть не должно).
// Метки записи переносит не список ENVELOPE_SECTIONS, а row.writeTs === true
// у конвертных строк матрицы.
import { bus } from '../core/bus.js';
import { loadArchive } from '../data/archive.js';
import { loadFast } from '../data/fast.js';
import { loadHabits, loadTombstones, pruneResolvedTombstones } from '../data/habits.js';
import { loadPrayer } from '../data/prayer.js';
import { loadQaza, loadQazaLog } from '../data/qaza.js';
import { loadRecords } from '../data/records.js';
import { loadSchedule } from '../data/schedule.js';
import { loadSleep } from '../data/sleep.js';
import {
  SECTION_WRITE_TS_KEY, STORAGE_KEYS, loadSectionWriteTs, sectionWriteTsJson,
} from '../data/storage.js';
import { MATRIX_STORAGE_KEY } from '../data/matrix.js';
import { loadSyncPending, syncTs } from './core.js';
import { mergeCloudIntoLocal, unwrapSection } from './merge.js';
import { CLOUD_SECTIONS } from './sections.js';
import { planPlannerApply, writeStaged } from './apply-engine.js';

// Слияние облачного снимка с локальным состоянием и запись изменившихся
// разделов. Разделы, которые слияние не меняло, не пишутся вовсе (см.
// шапку); stage собирается без записей, сравнением «до/после» по каждой
// строке матрицы CLOUD_SECTIONS.
//
// Возвращает явный результат (ТЗ V2 B4, контракт 0.5 §6.5):
//   true  — слияние применено или применять нечего: локальное состояние
//           включает прочитанный снимок, PUT по его ETag допустим;
//   false — хранилище отвергло запись (writeStaged откатил применение,
//           storage:error эмитит он сам): состояние НЕ включает снимок.
//           Молчаливый return здесь означал бы, что CAS-цикл sync.js
//           отправит PUT старого тела с новой If-Match и затрёт сервер.
//
// opts.assumeNewer — ветка 412 (ТЗ V2 B4.4): перечитанный после конфликта
// снимок доказанно другая версия, и гейт новизны по updatedAt решать не
// может — локальные часы устройства могут стоять далеко впереди/позади
// чужих. Доменные правила разделов (надгробия, конверты, версии plannerV1)
// разрешают конфликт как обычно, безусловного overwrite и здесь нет.
export function applyMergedFromCloud(previous, opts) {
  const local = {
    habits: loadHabits(),
    records: loadRecords(),
    qaza: loadQaza(true),
    prayer: loadPrayer() || {},
    fast: loadFast() || null,
    qazaLog: loadQazaLog() || null,
    sleep: loadSleep() || null,
    schedule: loadSchedule(),
    archive: loadArchive(),
    tombstones: loadTombstones(),
  };
  // Метки записи цельных разделов: слияние сравнивает по ним конверты
  // (P1-3), а победившая метка переносится в карту тем же stage ниже
  const sectionWrites = loadSectionWriteTs();
  const merged = mergeCloudIntoLocal(local, previous, {
    pendingSections: loadSyncPending(),
    localTs: syncTs(),
    sectionWrites: sectionWrites,
    assumeNewer: opts !== null && opts !== undefined && opts.assumeNewer === true,
  });
  // plannerV1 сливается независимо от «ок новее» соседних разделов:
  // CRDT-состояние разрешают Lamport-версии, а не метка снимка; старый
  // узел plannerV1 всё равно не может «воскресить» локальные tombstones
  const plannerStage = planPlannerApply(previous.plannerV1);
  if (!merged && !plannerStage) return true;

  const stage = [];
  if (merged) {
    for (let i = 0; i < CLOUD_SECTIONS.length; i++) {
      const row = CLOUD_SECTIONS[i];
      if (!row.key) continue;
      const before = local[row.name] === undefined ? null : local[row.name];
      const after = merged[row.name] === undefined ? null : merged[row.name];
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      stage.push({ key: row.key, value: JSON.stringify(after), section: row.name });
    }
  }
  if (plannerStage) {
    stage.push({ key: STORAGE_KEYS.plannerEnvelope, value: plannerStage.envValue });
    stage.push({ key: MATRIX_STORAGE_KEY, value: plannerStage.tasksValue });
  }
  if (stage.length === 0) return true;

  // Победивший в слиянии конверт переносит свою метку в локальную карту тем
  // же stage: раздел поменял содержимое — значит, выиграла облачная сторона
  // (цельные разделы сливаются целиком), и следующее сравнение должно идти
  // от её метки записи. Откат фазы записи возвращает и карту. Только
  // конвертные разделы (row.writeTs === true в матрице): у коллекций
  // (habits, records…) меток записи нет.
  const writeTsUpdates = {};
  for (let i = 0; i < stage.length; i++) {
    let writesTs = false;
    for (let j = 0; j < CLOUD_SECTIONS.length; j++) {
      if (CLOUD_SECTIONS[j].name === stage[i].section &&
          CLOUD_SECTIONS[j].writeTs === true) {
        writesTs = true;
        break;
      }
    }
    if (!writesTs) continue;
    const incoming = unwrapSection(previous[stage[i].section]);
    if (incoming.ts > 0) writeTsUpdates[stage[i].section] = incoming.ts;
  }
  const writeTsJson = sectionWriteTsJson(writeTsUpdates);
  if (writeTsJson) stage.push({ key: SECTION_WRITE_TS_KEY, value: writeTsJson });

  // Запись с откатом (фаза 3) целиком в writeStaged: на отказе записи он
  // сам эмитит storage:error — сюда возвращается false, и CAS-цикл sync.js
  // не отправит PUT старого тела с новой If-Match (ТЗ V2 B4).
  if (!writeStaged(stage)) return false;

  // В слитом списке может остаться привычка с надгробием — живая локально и
  // вернувшаяся на сервер (ветка extra привычку с надгробием не привозит,
  // №45). Её метка снимается, иначе уехала бы наверх при этом же PUT
  pruneResolvedTombstones(merged && merged.habits);
  // Слияние уже в хранилище: подписчик sync:applied перечитает состояние,
  // запустит архивацию (снимок мог принести старую детализацию) и перерисует
  // видимый экран
  bus.emit('sync:applied');
  return true;
}
