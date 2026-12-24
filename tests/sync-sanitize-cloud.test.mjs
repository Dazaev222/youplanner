// №44: Sanitize instead of reject — test file demonstrating that broken entries
// are filtered out while valid ones are preserved, rather than rejecting entire section.
// This prevents partial data loss when only some habits/records are corrupted.

import assert from 'assert';
import { sanitizeCloudHabits, sanitizeCloudRecords } from '../js/sync/core.js';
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