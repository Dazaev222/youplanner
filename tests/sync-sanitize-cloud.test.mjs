// №44: Sanitize instead of reject — test file demonstrating that broken entries
// are filtered out while valid ones are preserved, rather than rejecting entire section.
// This prevents partial data loss when only some habits/records are corrupted.

import assert from 'assert';
import { sanitizeCloudArchive, sanitizeCloudHabits, sanitizeCloudRecords } from '../js/sync/core.js';
import test from 'node:test';

test('sanitizeCloudHabits preserves valid items and filters garbage', () => {
  // Mix of good habits, invalid types (null, array), missing fields
  const input = [
    { id: 'h1', name: 'Drink water', type: 'boolean' },       // valid
    null,                                                       // invalid - skip
    [1, 2, 3],                                                  // invalid - skip (array)
    { id: '', name: 'Empty ID', type: 'number' },             // invalid - empty id
    { name: 'No ID', type: 'choice' },                         // invalid - no id field
    { id: 'h2', name: '   ', type: 'boolean' },               // valid structure but whitespace-only name
    { id: 'h3', type: 'unknown_type' },                       // invalid - unknown type
    { id: 'h4', name: 'Exercise', type: 'number' },           // valid
  ];
  
  const result = sanitizeCloudHabits(input);
  
  // Should have 2 clean habits (id+name+type valid; h2 with whitespace-only name is still kept as it's structurally sound)
  assert.strictEqual(result.length, 2);
  assert.deepStrictEqual(
    [{ id: 'h1', name: 'Drink water', type: 'boolean' },
     { id: 'h4', name: 'Exercise', type: 'number' }],
    result
  );
});

test('sanitizeCloudHabits returns null for non-array input', () => {
  assert.strictEqual(sanitizeCloudHabits(null), null);
  assert.strictEqual(sanitizeCloudHabits({}), null);
  assert.deepStrictEqual(sanitizeCloudHabits([]), []);  // Empty array stays as empty array, not null
  assert.strictEqual(sanitizeCloudHabits('string'), null);
});

test('sanitizeCloudHabits handles completely invalid entries gracefully', () => {
  const allGarbage = [null, [], {}, { id: 123 }, { name: 'missing type' }];
  assert.deepStrictEqual(sanitizeCloudHabits(allGarbage), []);  // Returns empty array when nothing survives
  
  const mixedValid = [{ id: 'v', name: 'valid', type: 'boolean' }, ...allGarbage];
  const result = sanitizeCloudHabits(mixedValid);
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].id, 'v');
});

test('sanitizeCloudRecords filters invalid date keys and day objects', () => {
  // Date format check mirrors qaza log validation (YYYY-MM-DD pattern only, NOT semantic calendar)
  const input = {
    '2026-12-24': { habit_hydration: true, note: 'good day' },  // valid structure
    'invalid-date': { junk: true },                            // doesn't match YYYY-MM-DD - skip
    '2026-13-01': { badMonth: true },                          // Pattern matches (\d{4}-\d{2}) even if month >12 — kept by design
    null: { wonkeyNullValueOk: false },                        // null key skipped entirely
    '2026-12-25': null,                                        // null value → skip this entry
    '2026-12-26': ['not an object'],                           // array value → skip
    '2026-12-27': { morning: 'run', evening: 'read' },        // another valid one
    'bad-key-123': { something: true },                        // doesn't match pattern → skip
  };
  
  const result = sanitizeCloudRecords(input);
  
  // Valid dates matching the pattern survive: 24th, 27th, AND semantically-wrong ones like 13-01 that pass regex
  assert.deepStrictEqual(Object.keys(result).sort(), ['2026-12-24', '2026-12-27', '2026-13-01']);
});

test('sanitizeCloudRecords returns null for non-object input', () => {
  assert.strictEqual(sanitizeCloudRecords(null), null);
  assert.strictEqual(sanitizeCloudRecords([]), null);
  assert.strictEqual(sanitizeCloudRecords('dict-like-string'), null);
  assert.deepStrictEqual(sanitizeCloudRecords({}), {});  // Empty object stays as empty object
});

test('sanitizeCloudRecords handles all-garbage gracefully', () => {
  const totalGarbage = { 'invalid': null, 'alsonot': 'string-value', null: {} };
  const result = sanitizeCloudRecords(totalGarbage);
  // Every entry fails validation → returns empty object (not undefined/null)
  assert.deepStrictEqual(result, {});
  
  const partiallyBad = { '2026-12-24': { ok: true }, 'not-a-date': {} };
  const mixedResult = sanitizeCloudRecords(partiallyBad);
  assert.deepStrictEqual(Object.keys(mixedResult), ['2026-12-24']);
});
// ── №46: sanitizeCloudArchive — архив переживает битые месяцы/разделы ──────────
// Прежний валидатор (validCloudArchive) отвергал ВЕСЬ раздел при одном битом
// ключе месяца; теперь битое отфильтровывается молча, валидные сводки живут.
// Форма результата зеркалит normalizeArchive (js/data/archive.js): все четыре
// раздела { sleep, fast, qaza, records } присутствуют всегда.

test('sanitizeCloudArchive keeps valid months, drops broken keys and values', () => {
  const input = {
    version: 1,
    sleep: {
      months: {
        '2026-11': { days: 30, totalMin: 13000 },   // valid
        'nov-2026': { junk: true },                 // bad key → dropped
        '2026-12': null,                            // bad value → dropped
        '2026-13': ['array'],                       // array value → dropped
      },
    },
    fast: {
      months: {
        '2026-11': { done: 12, added: 3 },          // valid
        'not-a-month': { x: 1 },                    // bad key → dropped
      },
      since: '2024-09-05',                          // valid YYYY-MM-DD → kept
    },
    qaza: { months: {} },                           // valid empty part
    records: { months: { '2026-12': { days: 28, habits: {} } } },  // valid
  };

  const result = sanitizeCloudArchive(input);

  assert.deepStrictEqual(Object.keys(result).sort(),
    ['fast', 'qaza', 'records', 'sleep', 'version']);
  assert.strictEqual(result.version, 1);
  assert.deepStrictEqual(Object.keys(result.sleep.months), ['2026-11']);
  assert.deepStrictEqual(Object.keys(result.fast.months), ['2026-11']);
  assert.equal(result.fast.since, '2024-09-05');
  assert.deepStrictEqual(result.qaza, { months: {} });
  assert.deepStrictEqual(Object.keys(result.records.months), ['2026-12']);
});

test('sanitizeCloudArchive degrades broken parts to empty months, never drops the key', () => {
  // Структурно сломанный раздел не исчезает из архива — как в normalizeMonthsPart:
  // mergeArchive и рендер ждут все четыре ключа.
  const input = {
    version: 1,
    sleep: null,                                   // part missing entirely
    fast: 'corrupted string',                      // wrong type
    qaza: { months: 'not-an-object' },             // corrupted months map
    records: {},                                   // no months key
  };

  const result = sanitizeCloudArchive(input);

  assert.deepStrictEqual(result.sleep, { months: {} });
  assert.deepStrictEqual(result.fast, { months: {} });
  assert.ok(!('since' in result.fast), 'битый раздел не несёт since');
  assert.deepStrictEqual(result.qaza, { months: {} });
  assert.deepStrictEqual(result.records, { months: {} });
});

test('sanitizeCloudArchive drops malformed fast.since but keeps months', () => {
  const result = sanitizeCloudArchive({
    version: 1,
    sleep: { months: {} },
    fast: { months: { '2026-12': { done: 1 } }, since: '2026-12-32T00:00Z' },
    qaza: { months: {} },
    records: { months: {} },
  });
  assert.ok(!('since' in result.fast), 'since не YYYY-MM-DD → отброшен');
  assert.deepStrictEqual(Object.keys(result.fast.months), ['2026-12']);
});

test('sanitizeCloudArchive returns null only for un-understandable sections', () => {
  assert.strictEqual(sanitizeCloudArchive(null), null);
  assert.strictEqual(sanitizeCloudArchive([]), null);
  assert.strictEqual(sanitizeCloudArchive('dict'), null);
  assert.strictEqual(sanitizeCloudArchive({ version: 999 }), null, 'чужой version');
  assert.strictEqual(sanitizeCloudArchive({ version: undefined }), null, 'без version');

  // Полностью пустой, но с правильной версией — допустимая заготовка архива.
  const emptyish = sanitizeCloudArchive({ version: 1 });
  assert.deepStrictEqual(emptyish, {
    version: 1,
    sleep: { months: {} }, fast: { months: {} },
    qaza: { months: {} }, records: { months: {} },
  });
});

test('sanitizeCloudArchive output always passes validCloudArchive shape rules', () => {
  // Инвариант: результат санитайзера никогда не даёт apply-engine значению,
  // которое строгие правила формы (как в backup.js / старых снимках) отклонили бы.
  const tricky = {
    version: 1,
    sleep: { months: { '2026-02': { a: 1 }, '6-2026': {}, '': {} } },
    fast: { months: [], since: '2026-02-30' },       // months массив — не карта
    qaza: { months: { '2026-13': { deep: { nested: true } } } },
    records: { nope: true },
  };
  const cleaned = sanitizeCloudArchive(tricky);
  // Все ключи месяцев соответствуют ^\d{4}-\d{2}$ и значения — объекты.
  const parts = ['sleep', 'fast', 'qaza', 'records'];
  for (const p of parts) {
    assert.ok(cleaned[p] && typeof cleaned[p].months === 'object');
    for (const [k, v] of Object.entries(cleaned[p].months)) {
      assert.match(k, /^\d{4}-\d{2}$/);
      assert.ok(v && typeof v === 'object' && !Array.isArray(v));
    }
  }
  if ('since' in cleaned.fast) assert.match(cleaned.fast.since, /^\d{4}-\d{2}-\d{2}$/);
});
