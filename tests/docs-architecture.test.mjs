// Каноническая документация: действующие документы в документация/, завершённые
// материалы в документация/архив/. Проверяются структура, единственный источник
// контракта и разрешимость ссылок именно действующих документов. Ссылки внутри
// архива сохраняют исторические пути и намеренно не переписываются.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const docsDir = join(root, 'документация');
const archiveDir = join(docsDir, 'архив');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

const ACTIVE = [
  'документация/README.md',
  'документация/ПРОЕКТ.md',
  'документация/СТАТУС.md',
  'документация/ТЗ-И-КОНТРАКТЫ.md',
  'документация/руководства/ЗАПУСК-И-ПРОВЕРКИ.md',
  'документация/контракты/ПОДРОБНАЯ-СПЕЦИФИКАЦИЯ.md',
  'документация/контракты/ДНЕВНИК-ДАННЫЕ.md',
  'документация/контракты/ДНЕВНИК-ИНТЕРФЕЙС.md',
  'документация/контракты/ИНТЕГРАЦИЯ-HARNESS.md',
];

const ARCHIVED = [
  'документация/архив/МАСТЕР-ПЛАН-2026-11-18.md',
  'документация/архив/ТЗ-ЧИТАЕМОСТЬ-2026-11.md',
  'документация/архив/ТЗ-ДНЕВНИК-ИНТЕРФЕЙС-2026-11.md',
  'документация/архив/ТЗ-HARNESS-V2-2026-11-13.md',
  'документация/архив/КОНТРАКТ-HARNESS-0.5-2026-11-14.md',
  'документация/архив/ОТЧЁТ-HARNESS-2026-11-14.md',
];

const MIGRATIONS = [
  ['docs/PROJECT_SPEC.md', 'документация/ПРОЕКТ.md'],
  ['docs/PROJECT_STATUS.md', 'документация/СТАТУС.md'],
  ['docs/tz/README.md', 'документация/ТЗ-И-КОНТРАКТЫ.md'],
  ['docs/tz/PROJECT_DETAILS.md', 'документация/контракты/ПОДРОБНАЯ-СПЕЦИФИКАЦИЯ.md'],
  ['docs/tz/DIARY_BACKEND.md', 'документация/контракты/ДНЕВНИК-ДАННЫЕ.md'],
  ['docs/tz/DIARY_FRONTEND.md', 'документация/контракты/ДНЕВНИК-ИНТЕРФЕЙС.md'],
  ['docs/tz/MASTER_ARCHITECTURE_PLAN.md', 'документация/архив/МАСТЕР-ПЛАН-2026-11-18.md'],
  ['docs/tz/FRONTEND_READABILITY_FIX.md', 'документация/архив/ТЗ-ЧИТАЕМОСТЬ-2026-11.md'],
  ['docs/tz/HARNESS_V2.md', 'документация/архив/ТЗ-HARNESS-V2-2026-11-13.md'],
  ['docs/tz/HARNESS_CONTRACT.md', 'документация/архив/КОНТРАКТ-HARNESS-0.5-2026-11-14.md'],
  ['docs/tz/HARNESS_MODE_CHANGE_2026-11-14.md', 'документация/архив/ОТЧЁТ-HARNESS-2026-11-14.md'],
  ['docs/ADR-hybrid-harness-architecture.md', 'документация/решения/ADR-2026-11-08-HARNESS.md'],
  ['docs/ADR-2026-11-08-applyCloudData-descriptors.md', 'документация/решения/ADR-2026-11-08-APPLY-CLOUD-DATA.md'],
];

const REMOVED = [
  'Spec.md', 'status.md', 'DAY_REPORT.md', 'NIGHT_REPORT.md', 'WORKER-C-REPORT.md',
  'docs/ARCHITECTURE.md', 'docs/MASTER_TZ_HARNESS.md',
  'docs/CONTRACT-0.5-harness-firebase.md', 'docs/SPEC-ARCHIVE-2026-11-13.md',
  'docs/DIARY_IMPLEMENTATION_PLAN.md', 'docs/DIARY_STAGE1_REPORT.md',
  'docs/DIARY_STAGE2_REPORT.md', 'docs/DIARY_STAGE3_REPORT.md',
  'docs/archive', 'docs/superpowers',
];

function listMarkdown(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (['node_modules', '.git', '.test_tmp', '.scratch'].includes(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listMarkdown(full));
    else if (extname(entry).toLowerCase() === '.md') out.push(full);
  }
  return out;
}

test('канонические документы существуют, непусты и имеют одного владельца темы', () => {
  for (const rel of ACTIVE) {
    assert.ok(existsSync(join(root, rel)), `нет ${rel}`);
    assert.ok(read(rel).trim().length > 400, `${rel} пуст или обрезан`);
  }
  assert.ok(!existsSync(join(docsDir, 'контракты', 'HARNESS-FIREBASE.md')),
    'YouPlanner не должен хранить вторую редакцию общего Harness-контракта');
});

test('README - вход, а не вторая спецификация', () => {
  const readme = read('README.md');
  assert.match(readme, /\]\(документация\/README\.md\)/);
  assert.match(readme, /\]\(документация\/ПРОЕКТ\.md\)/);
  assert.match(readme, /\]\(документация\/СТАТУС\.md\)/);
  assert.ok(readme.length < 12000, 'подробности должны жить в документации');
});

test('ПРОЕКТ описывает назначение, разделы, сценарии, хранение и синхронизацию', () => {
  const spec = read('документация/ПРОЕКТ.md');
  for (const [label, re] of [
    ['назначение', /назначени/i], ['разделы', /раздел/i],
    ['пользовательские сценарии', /сценари/i], ['хранение', /хранени/i],
    ['синхронизация', /синхронизац/i], ['безопасность', /безопасност/i],
    ['ссылки на действующие контракты', /\]\(контракты\//],
  ]) assert.match(spec, re, `ПРОЕКТ не содержит блок «${label}»`);
  assert.doesNotMatch(spec, /^##\s+(Баги|Исправления|Журнал заходов)/m,
    'ПРОЕКТ не должен быть журналом исправлений');
});

test('СТАТУС разделяет предписано, реализовано и проверено и содержит дату', () => {
  const status = read('документация/СТАТУС.md');
  for (const word of ['Предписано', 'Реализовано', 'Проверено']) {
    assert.match(status, new RegExp(word));
  }
  assert.match(status, /\d{4}-\d{2}-\d{2}/, 'СТАТУС не содержит дату актуальности');
  for (const section of ['Сделано', 'В работе', 'Баги', 'Блокеры', 'Непроверенное']) {
    assert.match(status, new RegExp(`^##\\s+${section}`, 'm'), `нет раздела «${section}»`);
  }
});

test('реестр миграции фиксирует судьбу каждого перенесённого документа', () => {
  const status = read('документация/СТАТУС.md');
  assert.match(status, /Реестр миграции документации/);
  for (const [oldPath, newPath] of MIGRATIONS) {
    assert.ok(status.includes(oldPath), `не упомянут старый путь ${oldPath}`);
    assert.ok(status.includes(newPath), `не указан новый путь ${newPath}`);
  }
  for (const oldPath of REMOVED.filter((p) => p.endsWith('.md'))) {
    assert.ok(status.includes(oldPath), `не указана судьба ${oldPath}`);
  }
});

test('старые активные пути удалены, завершённые материалы явно архивированы', () => {
  for (const [oldPath] of MIGRATIONS) {
    assert.ok(!existsSync(join(root, oldPath)), `старый активный путь ${oldPath} остался`);
  }
  for (const oldPath of REMOVED) {
    assert.ok(!existsSync(join(root, oldPath)), `путь ${oldPath} должен отсутствовать`);
  }
  for (const rel of ARCHIVED) {
    const text = read(rel);
    assert.match(text, /АРХИВ/, `${rel} без архивной маркировки`);
    assert.match(text, /не является|не используются|не исполняется/i,
      `${rel} без предупреждения о статусе`);
  }
});

test('все локальные Markdown-ссылки действующих документов разрешаются', () => {
  const broken = [];
  const files = [...listMarkdown(docsDir).filter((file) =>
    !file.startsWith(archiveDir)), join(root, 'README.md')];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      let target = match[1].trim();
      if (/^(https?:|mailto:|tel:|#|data:)/i.test(target)) continue;
      target = target.split('#')[0];
      if (!target) continue;
      try { target = decodeURIComponent(target); } catch { /* оставляем как есть */ }
      const resolved = resolve(dirname(file), target);
      if (!existsSync(resolved)) broken.push(`${relative(root, file)} -> ${target}`);
    }
  }
  assert.deepEqual(broken, [], `битые локальные ссылки:\n${broken.join('\n')}`);
});

test('общий Harness-контракт разрешается через канонический источник Bridge', () => {
  const contract = '../../telegram-bridge/документация/контракты/HARNESS-FIREBASE.md';
  assert.ok(existsSync(resolve(docsDir, contract)), 'нет канонического контракта Bridge');
  assert.ok(read('документация/контракты/ИНТЕГРАЦИЯ-HARNESS.md').includes(contract),
    'интеграционный документ не ссылается на владельца контракта');
});
