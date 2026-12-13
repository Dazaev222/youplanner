// Precache не должен тянуть pdf.js (аудит 2026-12-13). Два файла на 1.7 МБ
// скачивались и кэшировались при установке SW на каждом устройстве, хотя
// нужны только тем, кто открывает PDF в ассистенте, и подключаются лениво
// через dynamic import (js/ui/assistant-pdf.js). Для слабого устройства это
// лишние 1.7 МБ трафика и места в Cache Storage на старте.
//
// Приложение при этом обязано остаться работоспособным: файлы остаются в
// репозитории, а версия кэша поднимается — иначе старый кэш с pdf.js
// останется у пользователей.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SW = readFileSync(join(ROOT, 'sw.js'), 'utf8');

function readAssets() {
  const match = SW.match(/const ASSETS = \[([\s\S]*?)\];/);
  assert.ok(match, 'в sw.js не найден массив ASSETS');
  return Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g), (m) => m[1]);
}

const normalize = (href) => href.replace(/^\.\//, '');

test('pdf.js не попадает в precache', () => {
  const heavy = readAssets()
    .map(normalize)
    .filter((file) => /^js\/vendor\/pdf\..*\.mjs$/.test(file));

  assert.deepEqual(heavy, [],
    'precache снова тянет pdf.js: ' + heavy.join(', '));
});

test('pdf.js остаётся в репозитории для ленивой загрузки', () => {
  const missing = ['js/vendor/pdf.min.mjs', 'js/vendor/pdf.worker.min.mjs']
    .filter((file) => !existsSync(join(ROOT, file)));
  assert.deepEqual(missing, [], 'файлы pdf.js удалены, а не исключены из precache');

  const pdfUi = readFileSync(join(ROOT, 'js/ui/assistant-pdf.js'), 'utf8');
  assert.match(pdfUi, /import\s*\(\s*vendorPdfUrl\(/,
    'ленивая загрузка pdf.js из assistant-pdf.js потеряна');
});

test('версия кэша поднята, чтобы старый precache с pdf.js вытеснился', () => {
  const match = SW.match(/const CACHE = 'youplanner-v(\d+)'/);
  assert.ok(match, 'в sw.js не найдена версия CACHE');
  const version = Number(match[1]);
  assert.ok(version > 69,
    'версия кэша должна быть выше v69 (было v69), сейчас v' + version);
});
