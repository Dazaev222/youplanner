// matrix-view пересобирал всю сетку на каждый рендер (аудит 2026-12-13):
// screen.textContent = '' и четыре карточки с нуля — включая все строки задач
// и их обработчики. Теперь рендер сверяет снимок состава и отпечатки задач:
// неизменённые строки остаются теми же узлами, меняются только те, что
// реально изменились, а повторный рендер без изменений — no-op.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

/* --- Компактный фейковый DOM (как в tests/matrix-ui.test.mjs) -------------- */

function hasClass(node, name) {
  return String(node.className).split(/\s+/).indexOf(name) >= 0;
}

function makeClassList(node) {
  const read = () => String(node.className).split(/\s+/).filter(Boolean);
  return {
    add(...names) {
      const list = read();
      for (const name of names) if (list.indexOf(name) < 0) list.push(name);
      node.className = list.join(' ');
    },
    remove(...names) {
      node.className = read().filter(item => names.indexOf(item) < 0).join(' ');
    },
    toggle(name, force) {
      const list = read();
      const at = list.indexOf(name);
      const want = force === undefined ? at < 0 : !!force;
      if (want && at < 0) list.push(name);
      if (!want && at >= 0) list.splice(at, 1);
      node.className = list.join(' ');
      return want;
    },
    contains: (name) => read().indexOf(name) >= 0,
  };
}

function makeNode(tag, doc) {
  const node = {
    tagName: tag, className: '', innerHTML: '', hidden: false, value: '',
    disabled: false, style: {}, dataset: {}, children: [], _events: {},
    scrollTop: 0,
    _parent: null, _doc: doc,
    addEventListener(type, fn) { (node._events[type] || (node._events[type] = [])).push(fn); },
    removeEventListener(type, fn) {
      const list = node._events[type];
      const at = list ? list.indexOf(fn) : -1;
      if (at >= 0) list.splice(at, 1);
    },
    setAttribute(name, value) { node[name] = String(value); },
    getAttribute(name) { return node[name] === undefined ? null : String(node[name]); },
    hasAttribute(name) { return node[name] !== undefined; },
    removeAttribute(name) { delete node[name]; },
    appendChild(child) {
      if (!child) return child;
      child._parent = node;
      node.children.push(child);
      return child;
    },
    append(...list) { for (const child of list) if (child) node.appendChild(child); },
    removeChild(child) {
      const at = node.children.indexOf(child);
      if (at >= 0) { node.children.splice(at, 1); child._parent = null; }
      return child;
    },
    remove() { if (node._parent) node._parent.removeChild(node); },
    contains(other) {
      for (let cur = other; cur; cur = cur._parent) if (cur === node) return true;
      return false;
    },
    querySelectorAll(selector) {
      // Поддерживаем тот же минимум, что зовёт экран, плюс составные и
      // вложенные селекторы вида `[data-task-id="t1"] .matrix-check` —
      // ими №61 возвращает фокус после пересборки.
      const groups = String(selector).split(',').map(s => s.trim()).filter(Boolean);
      const matchesSimple = (n, part) => {
        let rest = part;
        const tag = rest.match(/^[a-zA-Z][\w-]*/);
        if (tag) {
          if (String(n.tagName).toLowerCase() !== tag[0].toLowerCase()) return false;
          rest = rest.slice(tag[0].length);
        }
        const tokenRe = /#[^.#\[\s]+|\.[^.#\[\s]+|\[[^\]]+\]/g;
        let consumed = 0;
        let m;
        while ((m = tokenRe.exec(rest))) {
          if (m.index !== consumed) return false;
          consumed = m.index + m[0].length;
          const tok = m[0];
          if (tok.charAt(0) === '#') {
            if (String(n.id || '') !== tok.slice(1)) return false;
          } else if (tok.charAt(0) === '.') {
            if (!hasClass(n, tok.slice(1))) return false;
          } else {
            const inner = tok.slice(1, -1);
            const eq = inner.indexOf('=');
            if (eq < 0) {
              if (!n.hasAttribute(inner)) return false;
            } else {
              const name = inner.slice(0, eq).trim();
              let want = inner.slice(eq + 1).trim();
              if (want.length >= 2 && (want.charAt(0) === '"' || want.charAt(0) === "'") &&
                  want.charAt(want.length - 1) === want.charAt(0)) {
                want = want.slice(1, -1);
              }
              let have = n.hasAttribute(name) ? n.getAttribute(name) : null;
              if (have === null && name.indexOf('data-') === 0 && n.dataset) {
                const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
                if (n.dataset[camel] !== undefined) have = String(n.dataset[camel]);
              }
              if (have !== want) return false;
            }
          }
        }
        return consumed === rest.length;
      };
      const matchesChain = (n, sel) => {
        const chain = sel.split(/\s+/).filter(Boolean);
        if (!chain.length) return false;
        if (!matchesSimple(n, chain[chain.length - 1])) return false;
        let cur = n._parent;
        for (let i = chain.length - 2; i >= 0; i--) {
          while (cur && !matchesSimple(cur, chain[i])) cur = cur._parent;
          if (!cur) return false;
          cur = cur._parent;
        }
        return true;
      };
      const out = [];
      const walk = (n) => {
        for (const child of n.children) {
          if (groups.some(sel => matchesChain(child, sel))) out.push(child);
          walk(child);
        }
      };
      walk(node);
      return out;
    },
    querySelector(selector) { return node.querySelectorAll(selector)[0] || null; },
    focus() { if (node._doc) node._doc.activeElement = node; },
    getBoundingClientRect() { return { top: 0, bottom: 40, left: 0, right: 100, width: 100, height: 40 }; },
    fire(type, event) {
      const detail = event || {};
      if (typeof detail.preventDefault !== 'function') detail.preventDefault = () => {};
      if (detail.target === undefined) detail.target = node;
      for (const fn of node._events[type] || []) fn(detail);
    },
  };
  node.childNodes = node.children;
  node.classList = makeClassList(node);
  let text = '';
  Object.defineProperty(node, 'textContent', {
    get: () => (node.children.length
      ? node.children.map(child => child.textContent).join('')
      : text),
    set: (value) => {
      text = value === null || value === undefined ? '' : String(value);
      if (text === '') {
        // Как браузер: удалённый из документа узел в фокусе отдаёт фокус body
        // (activeElement перестаёт указывать на снятое поддерево).
        if (doc && doc.activeElement) {
          for (let cur = doc.activeElement; cur; cur = cur._parent) {
            if (cur === node) { doc.activeElement = null; break; }
          }
        }
        for (const child of node.children) child._parent = null;
        node.children.length = 0;
      }
    },
  });
  return node;
}

function installDom(app) {
  const byId = {};
  const doc = app.sandbox.document;
  doc.createElement = (tag) => makeNode(tag, doc);
  doc.getElementById = (id) => byId[id] || null;
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];
  doc.activeElement = null;

  const host = makeNode('section', doc);
  host.id = 'matrix-view';
  const screen = makeNode('div', doc);
  screen.id = 'matrix-screen';
  screen.className = 'matrix-screen';
  host.appendChild(screen);
  const toast = makeNode('div', doc);
  toast.hidden = true;
  byId['matrix-view'] = host;
  byId['matrix-screen'] = screen;
  byId.toast = toast;
  doc.body = makeNode('body', doc);
  return { host, screen, toast, doc };
}

/* --- Данные --------------------------------------------------------------- */

function task(over) {
  return Object.assign({
    id: 't1', title: 'Задача', notes: '', due: null, doDate: null,
    priority: 0, done: false, doneAt: null,
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
    order: 1, archived: false,
  }, over || {});
}

function rows(screen) {
  return screen.querySelectorAll('.matrix-task');
}

function rowById(screen, id) {
  const found = rows(screen).filter((row) => row.dataset.taskId === id);
  assert.equal(found.length, 1, 'строка задачи ' + id + ' должна быть одна');
  return found[0];
}

function titleOf(row) {
  const found = row.querySelectorAll('.matrix-task-title');
  return found.length ? found[0].textContent : '';
}

function seed(app, list) {
  app.context.saveTasks(list);
  app.context.renderMatrixView();
}

/* --- Тесты ---------------------------------------------------------------- */

test('повторный рендер без изменений не пересобирает сетку', () => {
  const app = loadApp();
  const dom = installDom(app);
  seed(app, [task({ id: 't1', title: 'Первая' }), task({ id: 't2', title: 'Вторая' })]);

  const row1 = rowById(dom.screen, 't1');
  const row2 = rowById(dom.screen, 't2');
  const card = dom.screen.querySelectorAll('.matrix-card')[0];

  app.context.renderMatrixView();

  assert.equal(rowById(dom.screen, 't1'), row1, 'строка t1 пересоздана без изменений');
  assert.equal(rowById(dom.screen, 't2'), row2, 'строка t2 пересоздана без изменений');
  assert.equal(dom.screen.querySelectorAll('.matrix-card')[0], card, 'карточка пересоздана');
});

test('изменение одной задачи обновляет только её строку', () => {
  const app = loadApp();
  const dom = installDom(app);
  seed(app, [task({ id: 't1', title: 'Первая' }), task({ id: 't2', title: 'Вторая' })]);

  const row1 = rowById(dom.screen, 't1');
  const row2 = rowById(dom.screen, 't2');

  app.context.saveTasks([task({ id: 't1', title: 'Первая (правка)' }), task({ id: 't2', title: 'Вторая' })]);
  app.context.renderMatrixView();

  assert.equal(rowById(dom.screen, 't1'), row1, 'строка изменённой задачи заменена узлом');
  assert.equal(rowById(dom.screen, 't2'), row2, 'соседняя строка пересоздана');
  assert.equal(titleOf(row1), 'Первая (правка)', 'новая правка не попала в строку');
});

test('изменение состава задач пересобирает сетку с новым порядком', () => {
  const app = loadApp();
  const dom = installDom(app);
  seed(app, [task({ id: 't1', title: 'Первая' })]);

  app.context.saveTasks([
    task({ id: 't1', title: 'Первая' }),
    task({ id: 't2', title: 'Вторая', order: 2 }),
  ]);
  app.context.renderMatrixView();

  assert.equal(rows(dom.screen).length, 2, 'новая задача не появилась на экране');
  assert.equal(titleOf(rowById(dom.screen, 't2')), 'Вторая');
});

/* --- №61: scroll/focus при перерисовке того же экрана --------------------- */

test('№61 пересборка того же экрана сохраняет scrollTop и фокус на строке задачи', () => {
  const app = loadApp();
  const dom = installDom(app);
  seed(app, [
    task({ id: 't1', title: 'Первая', order: 1 }),
    task({ id: 't2', title: 'Вторая', order: 2 }),
  ]);

  const list = dom.screen.querySelectorAll('.matrix-list')[0];
  assert.ok(list, 'в сетке обязан быть scroll-контейнер .matrix-list');
  list.scrollTop = 120;
  const oldRow = rowById(dom.screen, 't1');
  oldRow.focus();
  assert.equal(dom.doc.activeElement, oldRow, 'фокус ставится на строку t1');

  // Форсируем полную пересборку того же экрана: меняем порядок строк
  // (tryPatchGrid видит другой order и возвращает false).
  app.context.saveTasks([
    task({ id: 't1', title: 'Первая', order: 2 }),
    task({ id: 't2', title: 'Вторая', order: 1 }),
  ]);
  app.context.renderMatrixView();

  const rebuiltRow = rowById(dom.screen, 't1');
  assert.notEqual(rebuiltRow, oldRow, 'смена порядка обязана пересобрать сетку целиком');
  const rebuiltList = dom.screen.querySelectorAll('.matrix-list')[0];
  assert.equal(rebuiltList.scrollTop, 120,
    'прокрутка того же экрана обязана пережить пересборку');
  assert.equal(dom.doc.activeElement, rebuiltRow,
    'фокус на строке задачи обязан вернуться после пересборки');
  assert.equal(dom.doc.activeElement.dataset.taskId, 't1');
});

test('№61 пересборка сохраняет прокрутку каждого квадранта отдельно', () => {
  const app = loadApp();
  const dom = installDom(app);
  seed(app, [
    task({ id: 't1', title: 'Важная 1', priority: 3, order: 1 }),
    task({ id: 't3', title: 'Важная 2', priority: 3, order: 2 }),
    task({ id: 't2', title: 'Обычная', priority: 0, order: 1 }),
  ]);

  const lists = dom.screen.querySelectorAll('.matrix-list');
  assert.equal(lists.length, 2, 'два непустых квадранта — два контейнера');
  lists[0].scrollTop = 120;
  lists[1].scrollTop = 200;

  // Полная пересборка того же экрана: меняем порядок внутри q2
  // (tryPatchGrid видит другой order и возвращает false).
  app.context.saveTasks([
    task({ id: 't1', title: 'Важная 1', priority: 3, order: 2 }),
    task({ id: 't3', title: 'Важная 2', priority: 3, order: 1 }),
    task({ id: 't2', title: 'Обычная', priority: 0, order: 1 }),
  ]);
  app.context.renderMatrixView();

  const rebuilt = dom.screen.querySelectorAll('.matrix-list');
  assert.equal(rebuilt.length, 2);
  assert.notEqual(rebuilt[0], lists[0], 'смена порядка обязана пересобрать сетку');
  assert.equal(rebuilt[0].scrollTop, 120, 'прокрутка q2 обязана пережить пересборку');
  assert.equal(rebuilt[1].scrollTop, 200, 'прокрутка q4 обязана пережить пересборку');
  assert.equal(rebuilt[0].dataset.scrollKey, 'q2');
  assert.equal(rebuilt[1].dataset.scrollKey, 'q4');
});

test('№61 смена набора контейнеров не сдвигает прокрутку по индексу', () => {
  const app = loadApp();
  const dom = installDom(app);
  seed(app, [
    task({ id: 't1', title: 'Обычная', priority: 0, order: 1 }),
    task({ id: 't2', title: 'Сделанная', priority: 3, order: 1, done: true }),
  ]);

  const list = dom.screen.querySelectorAll('.matrix-list')[0];
  list.scrollTop = 200;

  // showDone включается: перед q4 появляется контейнер q2, индекс q4 сдвигается.
  dom.screen.querySelectorAll('.matrix-toolbar-done')[0].fire('click');
  let lists = dom.screen.querySelectorAll('.matrix-list');
  assert.equal(lists.length, 2, 'с выполненной задачей контейнеров два');
  assert.equal(lists[0].scrollTop, 0, 'новый контейнер q2 остаётся на нуле');
  assert.equal(lists[1].scrollTop, 200, 'q4 сохраняет свою прокрутку');
  assert.equal(lists[0].dataset.scrollKey, 'q2');
  assert.equal(lists[1].dataset.scrollKey, 'q4');

  // showDone выключается: q2 исчезает, позиция q4 по-прежнему не теряется.
  dom.screen.querySelectorAll('.matrix-toolbar-done')[0].fire('click');
  lists = dom.screen.querySelectorAll('.matrix-list');
  assert.equal(lists.length, 1);
  assert.equal(lists[0].scrollTop, 200, 'q4 сохраняет прокрутку и при выключении');
  assert.equal(lists[0].dataset.scrollKey, 'q4');
});

test('№61 навигация (detail/archive) намеренно сбрасывает scrollTop и фокус', () => {
  const app = loadApp();
  const dom = installDom(app);
  seed(app, [
    task({ id: 't1', title: 'Первая', order: 1 }),
    task({ id: 't2', title: 'Вторая', order: 2 }),
  ]);

  const list = dom.screen.querySelectorAll('.matrix-list')[0];
  list.scrollTop = 120;
  const oldRow = rowById(dom.screen, 't1');
  oldRow.focus();

  // Сетка → полноэкранный квадрант: другой экран, восстанавливать нечего.
  app.context.openQuadrantView('q4');
  assert.equal(app.context.matrixDebugState().openQuadrant, 'q4');
  const detailBody = dom.screen.querySelectorAll('.matrix-detail-body')[0];
  assert.ok(detailBody, 'в detail-виде обязан быть scroll-контейнер .matrix-detail-body');
  assert.equal(detailBody.scrollTop, 0, 'навигация сбрасывает прокрутку в 0');
  assert.ok(!dom.doc.activeElement || dom.doc.activeElement === dom.doc.body,
    'навигация снимает фокус со старой строки сетки');

  // Detail → архив: тоже навигация, прокрутка и фокус не переезжают.
  detailBody.scrollTop = 80;
  const archiveBtn = dom.screen.querySelectorAll('.matrix-toolbar-archive')[0];
  assert.ok(archiveBtn, 'в detail-виде обязана быть кнопка архива');
  archiveBtn.fire('click');
  assert.equal(app.context.matrixDebugState().archiveOpen, true);
  const archiveBody = dom.screen.querySelectorAll('.matrix-detail-body')[0];
  assert.ok(archiveBody, 'в архиве обязан быть scroll-контейнер .matrix-detail-body');
  assert.equal(archiveBody.scrollTop, 0, 'переход в архив сбрасывает прокрутку в 0');
  assert.ok(!dom.doc.activeElement || dom.doc.activeElement === dom.doc.body,
    'переход в архив снимает фокус с detail-экрана');
});
