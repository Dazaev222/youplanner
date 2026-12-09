// Hosting public ".": без явных исключений `.env` и `setup.ps1` уедут в
// открытый доступ. Проверяем и .firebaseignore, и firebase.json, и precache.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REQUIRED = ['.env', '*.ps1', 'tests/', 'node_modules/', '.git/', '*.md'];

function ignoreMatch(pattern, file) {
  if (pattern === file) return true;
  if (pattern === '.env' && file === '.env') return true;
  if (pattern === '*.ps1' && file.endsWith('.ps1')) return true;
  if (pattern === '**/*.ps1' && file.endsWith('.ps1')) return true;
  if (pattern === '.env' || pattern === '**/.env') return file === '.env';
  if (pattern.endsWith('/')) return file === pattern.slice(0, -1)
    || file.startsWith(pattern);
  return false;
}

test('.firebaseignore существует и закрывает секреты', () => {
  const path = join(ROOT, '.firebaseignore');
  assert.equal(existsSync(path), true, '.firebaseignore отсутствует');
  const lines = readFileSync(path, 'utf8').split(/\r?\n/)
    .map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  for (const pattern of REQUIRED) {
    assert.ok(lines.includes(pattern), 'в .firebaseignore нет шаблона: ' + pattern);
  }
});

test('firebase.json: public ".", но .env и *.ps1 исключены', () => {
  const config = JSON.parse(readFileSync(join(ROOT, 'firebase.json'), 'utf8'));
  assert.equal(config.hosting.public, '.', 'public должен остаться "."');
  const ignore = config.hosting.ignore || [];
  assert.ok(ignore.some((pattern) => ignoreMatch(pattern, '.env')),
    'firebase.json ignore не исключает .env');
  assert.ok(ignore.some((pattern) => ignoreMatch(pattern, 'setup.ps1')),
    'firebase.json ignore не исключает *.ps1');
});

test('sw.js: в precache нет .env, .ps1 и файлов секретов', () => {
  const source = readFileSync(join(ROOT, 'sw.js'), 'utf8');
  const match = source.match(/const ASSETS = \[([\s\S]*?)\];/);
  assert.ok(match, 'в sw.js не найден ASSETS');
  const assets = Array.from(match[1].matchAll(/['"]([^'"]+)['"]/g), (m) => m[1]);
  for (const asset of assets) {
    assert.doesNotMatch(asset, /(^|\/)\.env(\.|$)/, 'секрет в precache: ' + asset);
    assert.doesNotMatch(asset, /\.ps1$/i, 'скрипт в precache: ' + asset);
    assert.doesNotMatch(asset, /secret|service-account|firebase-config/i,
      'файл секретов в precache: ' + asset);
  }
});
