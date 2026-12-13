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
      const parts = String(selector).split(',').map(s => s.trim()).filter(Boolean);
      const matches = (n) => parts.some((part) => {
        if (part.charAt(0) === '.') return hasClass(n, part.slice(1));
        if (part.charAt(0) === '[') return n.hasAttribute(part.slice(1, -1));
        return String(n.tagName).toLowerCase() === part.toLowerCase();
      });
      const out = [];
      const walk = (n) => {
        for (const child of n.children) {
          if (matches(child)) out.push(child);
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
