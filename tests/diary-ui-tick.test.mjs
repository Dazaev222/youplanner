// tick() раз в секунду не должен пересобирать и сортировать весь дневник.
// Кэш view-model пересобирается только при смене данных, а tick обновляет
// таймер по уже готовым значениям и не трогает DOM в скрытой вкладке.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  buildDiaryViewModel,
  tickDiaryViewModel,
} from '../js/harness/diary-ui/view-model.js';

const START = 1_000_000;

function projection(eventCount = 1000) {
  return {
    initialization: { startedAtMs: START, timeZone: 'UTC' },
    intervals: [{ startMs: START, endMs: null }],
    bestMs: 5000,
    events: Array.from({ length: eventCount }, (_, i) => ({
      eventId: 'event-' + i,
      occurredAtMs: START + i,
    })),
  };
}

test('tickDiaryViewModel считает таймер по кэшу, не пересобирая recent', () => {
  const vm = buildDiaryViewModel(projection(), START + 1000);
  const recent = vm.recent;

  const frame = tickDiaryViewModel(vm, START + 6000);
  assert.equal(frame.currentMs, 6000);
  assert.equal(frame.bestMs, 6000);
  assert.equal(vm.recent, recent, 'recent не должен пересобираться на каждом tick');

  const earlier = tickDiaryViewModel(vm, START + 2000);
  assert.equal(earlier.currentMs, 2000);
  assert.equal(earlier.bestMs, 5000, 'рекорд не уменьшается');
});

test('tick() в diary-ui/index.js не вызывает buildDiaryViewModel', async () => {
  const source = await readFile(
    new URL('../js/harness/diary-ui/index.js', import.meta.url), 'utf8');
  const match = source.match(/function tick\(\) \{([\s\S]*?)\n  \}/);
  assert.ok(match, 'не найден tick()');
  const body = match[1];

  assert.doesNotMatch(body, /buildDiaryViewModel/,
    'tick не должен пересобирать view-model каждую секунду');
  assert.match(body, /document\.hidden/,
    'tick не должен обновлять DOM в скрытой вкладке');
  assert.match(body, /tickDiaryViewModel|viewModel/,
    'tick должен пользоваться готовым кэшем');
});

test('view-model пересобирается при смене данных, а не в tick', async () => {
  const source = await readFile(
    new URL('../js/harness/diary-ui/index.js', import.meta.url), 'utf8');
  assert.match(source, /rebuildViewModel|updateViewModel|viewModel\s*=\s*buildDiaryViewModel/,
    'нужна точка пересборки кэша при инициализации/синхронизации');
});
