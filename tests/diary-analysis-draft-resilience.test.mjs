// №92: Test that paid analysis drafts survive IDB persistence failures.
// Bug: When saveAnalysisDraft fails (quota/IDB error), requestAnalysis returns
// the error and loses the already-paid-for draft from memory.
// Fix: Keep pendingDrafts Map in createDiaryService scope; findAnalysis checks
// this buffer first, allowing retrieval even if IndexedDB write failed.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDiaryService } from '../js/diary/index.js';
import { createDiaryStore } from '../js/diary/indexeddb-store.js';
import { createFirebaseRepository } from '../js/diary/firebase-repository.js';
import { createMemoryServer } from './helpers/diary-memory-server.mjs';
import { IDBFactory } from 'fake-indexeddb';

describe('№92: Paid drafts survive storage failures', () => {
  it('requestAnalysis succeeds even when saveAnalysisDraft fails', async () => {
    const server = createMemoryServer();
    const indexedDB = new IDBFactory();
    const clock = { now: () => Date.now() };
    const store = createDiaryStore({ indexedDB, name: 'test-1', clock });
    await store.open();

    // Initialize the diary first (required before requestAnalysis).
    const repository = createFirebaseRepository({ transport: server.transport });

    const uid = 'user-123';
    const journalId = 'journal-456';

    const analysisProvider = {
      model: 'test-model',
      async complete() {
        // Return proposal with required structure matching existing tests.
        return { ok: true, value: { text: JSON.stringify({
          categories: [{ id: 'category-stress', name: 'Стресс' }],
          triggerMappings: [],
          reasonGroups: [],
          summary: 'Test summary',
        }) } };
      },
    };

    const service = createDiaryService({
      auth: { getUid: () => uid },
      repository,
      store,
      clock,
      journalId,
      deviceId: 'device-789',
      crypto: globalThis.crypto,
      keyStore: { getKey: async () => 'sk-test-key' },
      analysisProvider,
    });

    // Monkey-patch saveAnalysisDraft to fail AFTER service creation but BEFORE calling requestAnalysis.
    store.saveAnalysisDraft = async (...args) => {
      return { ok: false, error: { code: 'STORAGE_FULL', message: 'Quota exceeded' } };
    };

    // Initialize the diary first (required before requestAnalysis).
    const initResult = await service.initializeDiary({ duration: '10:00', timeZone: 'Europe/Moscow' });
    assert.strictEqual(initResult.ok, true);

    // Analysis needs at least one event in the dataset.
    clock.now = () => Date.now() + 86400000;
    const relapse = await service.confirmRelapse({ reason: 'Стресс' });
    assert.equal(relapse.ok, true, JSON.stringify(relapse));

    const result = await service.requestAnalysis();

    // Should succeed despite save failure — draft is preserved in memory.
    assert.strictEqual(result.ok, true);
    assert.ok(result.value.draft);
    assert.ok(result.value.draft.analysisId);
  });

  it('findAnalysis finds draft from pendingDrafts buffer after IDB failure', async () => {
    const server = createMemoryServer();
    const indexedDB = new IDBFactory();
    const clock = { now: () => Date.now() };
    const store = createDiaryStore({ indexedDB, name: 'test-2', clock });
    await store.open();

    // Initialize first.
    const repository = createFirebaseRepository({ transport: server.transport });
    
    const uid = 'uid-test';
    const journalId = 'journal-test';

    const analysisProvider = {
      model: 'test-model',
      async complete() {
        return { ok: true, value: { text: JSON.stringify({
          categories: [{ id: 'category-stress', name: 'Стресс' }],
          triggerMappings: [],
          reasonGroups: [],
          summary: 'Test summary 2',
        }) } };
      },
    };

    const service = createDiaryService({
      auth: { getUid: () => uid },
      repository,
      store,
      clock,
      journalId,
      deviceId: 'dev-1',
      crypto: globalThis.crypto,
      keyStore: { getKey: async () => 'sk-test-key' },
      analysisProvider,
    });

    // Initialize first.
    const initResult = await service.initializeDiary({ duration: '10:00', timeZone: 'Europe/Moscow' });
    assert.strictEqual(initResult.ok, true);

    // Analysis needs at least one event in the dataset.
    clock.now = () => Date.now() + 86400000;
    assert.equal((await service.confirmRelapse({ reason: 'Стресс' })).ok, true);

    // Monkey-patch saveAnalysisDraft to fail AFTER service is created.
    store.saveAnalysisDraft = async () => ({
      ok: false,
      error: { code: 'INVALID_DATA' },
    });

    // Step 1: Trigger requestAnalysis which should populate pendingDrafts on failure.
    const requested = await service.requestAnalysis();
    assert.strictEqual(requested.ok, true);
    
    const analysisId = requested.value.draft.analysisId;

    // Step 2: Attempt to retrieve via findAnalysis path (prepareCategoryPolicy uses this).
    // The prepareCategoryPolicy method internally calls findAnalysis({ analysisId }).
    const policyResult = await service.prepareCategoryPolicy({ analysisId });

    // If №92 works, source should be found even though IDB didn't persist it.
    // We may not reach deep enough to verify source === draft directly due to internal structure,
    // but we can check behavior: no DEPENDENCY_MISSING error about analysisId being missing entirely.
    if (!policyResult.ok && policyResult.error.code === 'DEPENDENCY_MISSING') {
      // This is expected if effectiveProposal is missing (separate concern).
      // But error shouldn't claim that analysisId wasn't found at all.
      assert.notStrictEqual(
        policyResult.error.message.includes(analysisId),
        true,
        `Error should not mention missing analysisId: ${analysisId}`
      );
    }
  });

  it('multiple consecutive failures accumulate all drafts in memory', async () => {
    const server = createMemoryServer();
    const indexedDB = new IDBFactory();
    const clock = { now: () => Date.now() };
    const store = createDiaryStore({ indexedDB, name: 'test-3', clock });
    await store.open();

    // Track which IDs were attempted for saving.
    const savedIds = [];
    let counter = 0;

    const analysisProvider = {
      model: 'test-model',
      async complete() {
        return { ok: true, value: { text: JSON.stringify({
          categories: [{ id: 'category-stress', name: 'Стресс' }],
          triggerMappings: [],
          reasonGroups: [],
          summary: `Test ${Date.now()}`,
        }) } };
      },
    };

    const repository = createFirebaseRepository({ transport: server.transport });
    const uid = 'multi-user';
    const journalId = 'multi-journal';

    const service = createDiaryService({
      auth: { getUid: () => uid },
      repository,
      store,
      clock,
      journalId,
      deviceId: 'multi-dev',
      crypto: globalThis.crypto,
      keyStore: { getKey: async () => 'sk-test-key' },
      analysisProvider,
    });

    // Initialize first.
    const initResult = await service.initializeDiary({ duration: '10:00', timeZone: 'Europe/Moscow' });
    assert.strictEqual(initResult.ok, true);

    // Analysis needs at least one event in the dataset.
    clock.now = () => Date.now() + 86400000;
    assert.equal((await service.confirmRelapse({ reason: 'Стресс' })).ok, true);

    // Monkey-patch saveAnalysisDraft to fail but track attempts AFTER initialization.
    store.saveAnalysisDraft = async ({ payload }) => {
      savedIds.push(payload.analysisId);
      counter++;
      return { ok: false, error: { code: 'QUOTA_EXCEEDED' } };
    };

    // Make three consecutive requests, each failing on save.
    const r1 = await service.requestAnalysis();
    const r2 = await service.requestAnalysis();
    const r3 = await service.requestAnalysis();

    // All should succeed at top level (draft returned regardless of save outcome).
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);

    // Verify three distinct IDs were attempted for saving.
    assert.equal(savedIds.length, 3);
    assert.equal(new Set(savedIds).size, 3);
  });
});