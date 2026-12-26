// №92 follow-up: applyAnalysis удаляет черновик из буфера pendingDrafts
// после успешного применения, чтобы findAnalysis при повторном вызове уже шёл
// в IndexedDB/снимок, а не возвращал старый буфер.
// Путь проверки через публичный API: prepareCategoryPolicy вызывает findAnalysis.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDiaryService } from '../js/diary/index.js';
import { createDiaryStore } from '../js/diary/indexeddb-store.js';
import { createFirebaseRepository } from '../js/diary/firebase-repository.js';
import { createMemoryServer } from './helpers/diary-memory-server.mjs';
import { IDBFactory } from 'fake-indexeddb';

describe('№92: applied draft deleted from pendingDrafts buffer', () => {
  it('after successful applyAnalysis the draft no longer comes from buffer', async () => {
    const server = createMemoryServer();
    const indexedDB = new IDBFactory();
    const clock = { now: () => Date.now() };
    const store = createDiaryStore({ indexedDB, name: 'draft-cleanup', clock });
    await store.open();

    const uid = 'uid-test';
    const journalId = 'journal-test';

    const analysisProvider = {
      model: 'test-model',
      async complete() {
        return {
          ok: true,
          value: {
            text: JSON.stringify({
              categories: [{ id: 'category-stress', name: 'Стресс' }],
              triggerMappings: [],
              reasonGroups: [],
              summary: 'Cleanup test summary',
            }),
          },
        };
      },
    };

    const repository = createFirebaseRepository({ transport: server.transport });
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

    // Initialize and create an event so the analysis dataset is non-empty.
    const initResult = await service.initializeDiary({ duration: '10:00', timeZone: 'Europe/Moscow' });
    assert.strictEqual(initResult.ok, true);

    clock.now = () => Date.now() + 86400000;
    assert.equal((await service.confirmRelapse({ reason: 'Стресс' })).ok, true);

    // Monkey-patch saveAnalysisDraft to fail AFTER initialization.
    store.saveAnalysisDraft = async () => ({
      ok: false,
      error: { code: 'INVALID_DATA' },
    });

    // Step 1: requestAnalysis → populates pendingDrafts on failure.
    const requested = await service.requestAnalysis();
    assert.strictEqual(requested.ok, true);
    const draftId = requested.value.draft.analysisId;

    // Sanity: prepareCategoryPolicy finds the draft via buffer (first call only).
    const prepared = await service.prepareCategoryPolicy({ analysisId: draftId });
    assert.strictEqual(prepared.ok, true, JSON.stringify(prepared));

    // Step 2: applyAnalysis with proposal from above — should succeed and remove from buffer.
    const applied = await service.applyAnalysis({
      proposal: prepared.value.proposal,
      consent: true,
    });
    assert.strictEqual(applied.ok, true, JSON.stringify(applied));
    assert.strictEqual(applied.value.analysisId, draftId);

    // Step 3: After successful apply, lookup must NOT come from the buffer.
    // The draft was deleted from pendingDrafts; with save failing and never
    // written to the store, a repeat lookup resolves to nothing instead of
    // silently re-serving the old buffered draft. Since the policy is now applied,
    // any further attempt returns STALE_ANALYSIS or similar, not success.
    const afterApply = await service.prepareCategoryPolicy({ analysisId: draftId });
    assert.notStrictEqual(afterApply.ok, true,
      'черновик больше не должен находиться через буфер после apply');
  });
});