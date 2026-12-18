// Блоки статистики собирались через innerHTML: каждый рендер разбирал HTML
// заново и заменял все узлы, хотя менялась одна цифра (аудит 2026-12-13).
// Теперь строки сводки, столбики графика и клетки сетки строятся один раз,
// а повторный рендер обновляет только изменившиеся значения.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

/* --- Компактный фейковый DOM (как в tests/matrix-partial-render.test.mjs) --- */

// Класс у SVG-узлов ставится через атрибут, у HTML — через className.
function hasClass(node, name) {
  const own = typeof node.getAttribute === 'function' ? node.getAttribute('class') : null;
  return String(own || node.className).split(/\s+/).indexOf(name) >= 0;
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
    _parent: null, _doc: doc, _attrs: {},
    addEventListener(type, fn) { (node._events[type] || (node._events[type] = [])).push(fn); },
    removeEventListener() {},
    setAttribute(name, value) { node._attrs[name] = String(value); },
    getAttribute(name) { return node._attrs[name] === undefined ? null : node._attrs[name]; },
    hasAttribute(name) { return node._attrs[name] !== undefined; },
    removeAttribute(name) { delete node._attrs[name]; },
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
    querySelectorAll(selector) {
      const parts = String(selector).split(',').map(s => s.trim()).filter(Boolean);
      const matches = (n) => parts.some((part) => {
        if (part.charAt(0) === '.') return hasClass(n, part.slice(1));
        if (part.charAt(0) === '[') {
          const inner = part.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq < 0) return n.hasAttribute(inner);
          return n.getAttribute(inner.slice(0, eq)) === inner.slice(eq + 1).replace(/^"|"$/g, '');
        }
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

function installStatsDom(app) {
  const byId = {};
  const doc = app.sandbox.document;
  doc.createElement = (tag) => makeNode(tag, doc);
  // SVG строится через namespace: без него точечный путь недоступен.
  doc.createElementNS = (ns, tag) => makeNode(tag, doc);
  doc.getElementById = (id) => byId[id] || null;
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];

  const boxes = {};
  for (const id of ['stats-habit-summary', 'stats-habit-chart', 'stats-habit-grid']) {
    const box = makeNode('div', doc);
    box.id = id;
    byId[id] = box;
    boxes[id] = box;
  }
  doc.body = makeNode('body', doc);
  return boxes;
}

const HABIT = { id: 'h1', name: 'Чтение', type: 'boolean', goal: 1 };

function seed(app) {
  const store = app.sandbox.localStorage;
  store.setItem('youplanner.habits', JSON.stringify([HABIT]));
  app.context.setStatsHabitId('h1');
  const today = new Date();
  const iso = (day) => {
    const d = new Date(today.getFullYear(), today.getMonth(), day);
    return app.context.toISODate(d);
  };
  app.context.setRecord(iso(1), 'h1', true);
  app.context.setRecord(iso(2), 'h1', true);
  app.context.setRecord(iso(3), 'h1', true);
}

function summaryValues(box) {
  return box.querySelectorAll('.settings-row').map((row) => {
    const spans = row.children;
    return row.getAttribute('data-stat') + '=' + (spans[1] ? spans[1].textContent : '');
  });
}

/* --- Тесты ------------------------------------------------------------------ */

test('повторный рендер статистики переиспользует строки, столбики и клетки', () => {
  const app = loadApp();
  const boxes = installStatsDom(app);
  seed(app);

  app.context.renderStatsHabitView();

  const summaryRows = boxes['stats-habit-summary'].querySelectorAll('.settings-row');
  assert.equal(summaryRows.length, 4, 'строк сводки: ' + summaryRows.length);
  const svg = boxes['stats-habit-chart'].querySelector('svg');
  assert.ok(svg, 'график построен');
  const bars = svg.querySelectorAll('rect');
  assert.ok(bars.length >= 3, 'столбиков графика: ' + bars.length);
  const gridSvg = boxes['stats-habit-grid'].querySelector('svg');
  assert.ok(gridSvg, 'сетка построена');
  const cells = gridSvg.querySelectorAll('rect');
  assert.ok(cells.length > 0, 'клеток сетки: ' + cells.length);

  const before = {
    row: summaryRows[1],
    bar: bars[0],
    cell: cells[0],
    values: summaryValues(boxes['stats-habit-summary']).join('|'),
  };

  app.context.renderStatsHabitView();

  assert.equal(boxes['stats-habit-summary'].querySelectorAll('.settings-row')[1], before.row,
    'строка сводки остаётся тем же узлом');
  assert.equal(boxes['stats-habit-chart'].querySelector('svg'), svg,
    'svg графика остаётся тем же узлом');
  assert.equal(boxes['stats-habit-chart'].querySelectorAll('rect')[0], before.bar,
    'столбик остаётся тем же узлом');
  assert.equal(boxes['stats-habit-grid'].querySelector('svg'), gridSvg,
    'svg сетки остаётся тем же узлом');
  assert.equal(boxes['stats-habit-grid'].querySelectorAll('rect')[0], before.cell,
    'клетка сетки остаётся тем же узлом');
  assert.equal(summaryValues(boxes['stats-habit-summary']).join('|'), before.values,
    'значения не изменились');
});

test('сокращение графика убирает столбики из настоящего NodeList без pop()', () => {
  const app = loadApp();
  const boxes = installStatsDom(app);
  seed(app);

  app.context.renderStatsHabitView();
  const svg = boxes['stats-habit-chart'].querySelector('svg');
  const rects = svg.querySelectorAll('rect');
  assert.equal(rects.length, 3, 'до сокращения три столбика');

  // Настоящий querySelectorAll отдаёт NodeList: индексы и length, но не pop().
  const snapshot = svg.querySelectorAll;
  svg.querySelectorAll = (selector) => {
    const items = snapshot.call(svg, selector);
    const list = { length: items.length };
    items.forEach((item, i) => { list[i] = item; });
    return list;
  };

  const today = new Date();
  const iso = (day) => app.context.toISODate(new Date(today.getFullYear(), today.getMonth(), day));
  app.context.setRecord(iso(2), 'h1', false);
  app.context.setRecord(iso(3), 'h1', false);

  app.context.renderStatsHabitView();

  const left = snapshot.call(svg, 'rect');
  assert.equal(left.length, 1, 'лишние столбики убраны, оставшийся на месте');
});

test('изменение отметки обновляет значение, не пересобирая блок', () => {
  const app = loadApp();
  const boxes = installStatsDom(app);
  seed(app);

  app.context.renderStatsHabitView();
  const row = boxes['stats-habit-summary'].querySelectorAll('.settings-row')[3];
  const marksBefore = row.children[1].textContent;
  const cells = boxes['stats-habit-grid'].querySelectorAll('rect');
  const onBefore = cells.filter((cell) => hasClass(cell, 'is-on')).length;

  // Снимаем отметку за первое число: меняется одна цифра и одна клетка.
  const now = new Date();
  const iso1 = app.context.toISODate(new Date(now.getFullYear(), now.getMonth(), 1));
  app.context.setRecord(iso1, 'h1', false);

  app.context.renderStatsHabitView();

  assert.equal(boxes['stats-habit-summary'].querySelectorAll('.settings-row')[3], row,
    'строка сводки остаётся тем же узлом');
  assert.notEqual(row.children[1].textContent, marksBefore, 'значение отметок обновилось');
  const cellsAfter = boxes['stats-habit-grid'].querySelectorAll('rect');
  assert.equal(cellsAfter[0], cells[0], 'клетка остаётся тем же узлом');
  assert.equal(cellsAfter.filter((cell) => hasClass(cell, 'is-on')).length, onBefore - 1,
    'снятая отметка погасила ровно одну клетку');
});

/* --- №120: пустая и нулевая серии показывают пояснение ---------------------- */

//installStatsDom №120: расширяем набор узлов графика каза/привычки
function installStatsDom120(app, ids) {
  const byId = {};
  const doc = app.sandbox.document;
  doc.createElement = (tag) => makeNode(tag, doc);
  doc.createElementNS = (ns, tag) => makeNode(tag, doc);
  doc.getElementById = (id) => byId[id] || null;
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];

  const boxes = {};
  for (const id of ids) {
    const box = makeNode('div', doc);
    box.id = id;
    byId[id] = box;
    boxes[id] = box;
  }
  doc.body = makeNode('body', doc);
  return boxes;
}

test('№120: нулевая серия графика каза показывает пояснение вместо пустоты', () => {
  const app = loadApp();
  const boxes = installStatsDom120(app, [
    'stats-qaza-summary', 'stats-qaza-chart', 'stats-qaza-empty-note',
    'stats-qaza-period',
  ]);
  // хранилище чистое: ни записей, ни журнала — серия из нулей
  app.context.renderStatsQazaView();

  const note = boxes['stats-qaza-empty-note'];
  assert.equal(note.hidden, false, 'при нулевой серии пояснение должно появляться');
  assert.ok(note.textContent.length > 0, 'пояснение не должно быть пустым');
  assert.equal(boxes['stats-qaza-chart'].querySelector('svg'), null,
    'пустая серия не рисует столбики');
});

test('№120: серия с данными убирает пояснение', () => {
  const app = loadApp();
  const boxes = installStatsDom120(app, [
    'stats-qaza-summary', 'stats-qaza-chart', 'stats-qaza-empty-note',
    'stats-qaza-period',
  ]);
  const today = new Date();
  const iso = app.context.toISODate(today);
  app.context.setRecord(iso, 'h6', 2);
  app.context.touchRecordsVersion();

  app.context.renderStatsQazaView();
  assert.equal(boxes['stats-qaza-empty-note'].hidden, true,
    'при непустой серии пояснение не нужно');
  assert.ok(boxes['stats-qaza-chart'].querySelector('svg'),
    'график с данными построен');
});

test('№120: карточка привычки без отметок за период показывает пояснение', () => {
  const app = loadApp();
  const boxes = installStatsDom120(app, [
    'stats-habit-summary', 'stats-habit-chart', 'stats-habit-grid',
    'stats-habit-empty-note', 'stats-habit-title', 'stats-habit-period',
  ]);
  app.sandbox.localStorage.setItem('youplanner.habits',
    JSON.stringify([{ id: 'h1', name: 'Чтение', type: 'boolean', goal: 1 }]));
  app.context.setStatsHabitId('h1');

  app.context.renderStatsHabitView();
  const note = boxes['stats-habit-empty-note'];
  assert.equal(note.hidden, false, 'нулевая серия привычки обязана поясняться');
  assert.ok(note.textContent.length > 0, 'пояснение не должно быть пустым');
});