// Фон приложения: сжатие пользовательского фото и настройки затемнения.
// Слой данных без DOM: compressBgImage превращает File в Blob под размер
// экрана, load/save хранят Blob в IndexedDB (js/core/storage.js), уровень
// затемнения — числом в localStorage. Применение к странице — в app.js.
//
// Ключи сознательно не входят в STORAGE_KEYS: фон — локальная косметика
// устройства (как API-ключ ассистента), в Firebase и файлы копий она
// не попадает.

import { idbDelete, idbGet, idbPut } from '../core/storage.js';
import { compressImage } from './image.js';

export const BG_IMAGE_KEY = 'app-background-image';   // ключ записи в IDB
export const BG_PREFS_KEY = 'youplanner.app_bg';     // localStorage: {version, dim}
export const BG_DIM_DEFAULT = 20;                    // % — стартовое затемнение
const BG_PREFS_VERSION = 2;
const BG_BLOB_MAX = 800 * 1024;                      // потолок сжатой копии

// --- Затемнение -------------------------------------------------------------

function normalizeBgDim(dim) {
  if (typeof dim !== 'number' || !Number.isFinite(dim)) return BG_DIM_DEFAULT;
  return Math.round(Math.min(100, Math.max(0, dim)));
}

export function loadBgDim() {
  let parsed;
  try {
    const raw = localStorage.getItem(BG_PREFS_KEY);
    if (!raw) return BG_DIM_DEFAULT;
    parsed = JSON.parse(raw);
  } catch (e) {
    return BG_DIM_DEFAULT;
  }
  if (!parsed || typeof parsed !== 'object') return BG_DIM_DEFAULT;
  if (!Object.prototype.hasOwnProperty.call(parsed, 'version')) {
    const migrated = BG_DIM_DEFAULT;
    saveBgDim(migrated);
    return migrated;
  }
  if (parsed.version !== BG_PREFS_VERSION) return BG_DIM_DEFAULT;
  return normalizeBgDim(parsed.dim);
}

export function saveBgDim(dim) {
  try {
    localStorage.setItem(BG_PREFS_KEY, JSON.stringify({
      version: BG_PREFS_VERSION,
      dim: normalizeBgDim(dim),
    }));
    return true;
  } catch (e) {
    return false;   // затемнение — расходник: survives без записи
  }
}

function clearBgDim() {
  try { localStorage.removeItem(BG_PREFS_KEY); } catch (e) { /* пусто */ }
}

// --- Сжатие -----------------------------------------------------------------

// Потолок длинной стороны сжатой копии: длинная сторона экрана
// в физических пикселях (retina), в разумных пределах. Апскейл меньших
// картинок не делается — качества не добавит, вес вырастет: фактический
// масштаб считается внутри compressImage как min(1, maxSide/исходная).
function targetSide() {
  const screen = typeof window !== 'undefined' && window.screen;
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const longSide = screen ? Math.max(screen.width, screen.height)
    : Math.max(window.innerWidth, window.innerHeight);
  return Math.min(2048, Math.max(1136, Math.round(longSide * dpr)));
}

// File → Blob под размер экрана. Общее сжатие переехало в js/data/image.js
// (его же использует Vision в ассистенте); здесь — только фоновые параметры:
// длинная сторона экрана, потолок 800 КБ и нейтральное затемнение 20%.
export async function compressBgImage(file) {
  const compressed = await compressImage(file, {
    maxSide: targetSide(),
    maxBytes: BG_BLOB_MAX,
  });
  return { blob: compressed.blob, dim: BG_DIM_DEFAULT };
}

// --- Хранение ---------------------------------------------------------------

export async function loadBgBlob() {
  const value = await idbGet(BG_IMAGE_KEY);
  return value instanceof Blob ? value : null;
}

export async function saveBgBlob(blob) {
  return await idbPut(BG_IMAGE_KEY, blob);
}

// Полный сброс: и картинка, и затемнение. Возвращает true, когда данных
// точно больше нет (удаление отсутствующей записи — тоже успех).
export async function resetBg() {
  const ok = await idbDelete(BG_IMAGE_KEY);
  clearBgDim();
  return ok;
}
