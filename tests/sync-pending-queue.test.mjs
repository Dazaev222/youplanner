import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';
import { habit } from './helpers/fixtures.mjs';

for (const nextStatus of [200, 503]) {
  test(`pending новой правки сохраняется до ответа очередного PUT (${nextStatus})`, async () => {
    let releaseFirst;
    let releaseSecond;
    let firstStarted;
    let secondStarted;
    const firstSeen = new Promise((resolve) => { firstStarted = resolve; });
    const secondSeen = new Promise((resolve) => { secondStarted = resolve; });
    const firstReply = new Promise((resolve) => { releaseFirst = resolve; });
    const secondReply = new Promise((resolve) => { releaseSecond = resolve; });
    const puts = [];
    const response = (status = 200, body = null) => ({
      ok: status === 200, status, headers: { get: () => '"v1"' },
      json: async () => body, text: async () => JSON.stringify(body),
    });
    const app = loadApp({ fetchImpl: async (url, opts = {}) => {
      const root = !String(url).includes('backups') && !String(url).includes('-planner');
      if (root && opts.method === 'PUT') {
        puts.push(JSON.parse(opts.body));
        if (puts.length === 1) {
          firstStarted();
          return firstReply;
        }
        secondStarted();
        return secondReply;
      }
      return response(200, root ? { updatedAt: 1 } : null);
    } });
    app.context.markCloudReady();
    app.context.saveHabits([habit({ name: 'Первая правка' })]);
    const firstExchange = app.context.syncToCloud();
    await firstSeen;
    app.context.saveHabits([habit({ name: 'Новая правка' })]);
    app.context.scheduleSync();
    // Уход со вкладки снимает debounce и ставит повтор в очередь обмена.
    app.context.flushPendingSync();
    assert.equal(app.run('syncQueued'), true);
    releaseFirst(response());
    await firstExchange;
    await secondSeen;
    assert.equal(puts[0].habits[0].name, 'Первая правка');
    assert.equal(puts[1].habits[0].name, 'Новая правка');
    assert.equal(app.context.hasSyncPending('habits'), true,
      'старый ответ не подтверждает новую правку');
    const secondExchange = app.run('syncExchange');
    releaseSecond(response(nextStatus));
    await secondExchange;
    assert.equal(app.context.hasSyncPending('habits'), nextStatus !== 200);
    if (nextStatus !== 200) {
      assert.deepEqual(JSON.parse(app.sandbox.localStorage.getItem('youplanner.sync.pending')), { habits: true });
    }
  });
}
