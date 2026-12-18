import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadApp } from './helpers/load-app.mjs';

function makeNode() {
  const listeners = {};
  return {
    hidden: false,
    value: '',
    textContent: '',
    checked: false,
    clickCalls: 0,
    addEventListener(type, fn) {
      (listeners[type] || (listeners[type] = [])).push(fn);
    },
    fire(type, event = {}) {
      const evt = Object.assign({
        key: '',
        isComposing: false,
        defaultPrevented: false,
        preventDefault() { evt.defaultPrevented = true; },
      }, event);
      for (const fn of listeners[type] || []) fn(evt);
      return evt;
    },
    click() {
      this.clickCalls++;
      for (const fn of listeners.click || []) fn({ target: this });
    },
  };
}

function stubDom(app, ids) {
  const nodes = {};
  for (const id of ids) nodes[id] = makeNode();
  app.sandbox.document.getElementById = (id) => nodes[id] || null;
  app.sandbox.document.querySelector = (selector) =>
    selector.includes('settings-bg-upload') ? nodes['settings-bg-upload'] : null;
  app.sandbox.document.querySelectorAll = () => [];
  return nodes;
}

test('role=button: Enter и Space открывают связанный выбор файла', () => {
  const app = loadApp();
  const nodes = stubDom(app, [
    'assistant-pdf-btn', 'assistant-pdf-input',
    'assistant-image-btn', 'assistant-image-input',
    'settings-bg-upload', 'settings-bg-file',
  ]);
  app.context.bindEvents();

  for (const [labelId, inputId] of [
    ['assistant-pdf-btn', 'assistant-pdf-input'],
    ['assistant-image-btn', 'assistant-image-input'],
    ['settings-bg-upload', 'settings-bg-file'],
  ]) {
    for (const key of ['Enter', ' ']) {
      const before = nodes[inputId].clickCalls;
      const event = nodes[labelId].fire('keydown', { key });
      assert.equal(nodes[inputId].clickCalls, before + 1,
        `${labelId}: ${JSON.stringify(key)} не открыл выбор файла`);
      assert.equal(event.defaultPrevented, true,
        `${labelId}: ${JSON.stringify(key)} оставил браузерное действие`);
    }
    const before = nodes[inputId].clickCalls;
    nodes[labelId].fire('keydown', { key: 'Escape' });
    nodes[labelId].fire('keydown', { key: 'Enter', isComposing: true });
    assert.equal(nodes[inputId].clickCalls, before,
      `${labelId}: посторонняя клавиша или IME открыли выбор файла`);
  }
});

test('Enter в поле ключа ассистента сохраняет ключ, IME Enter не срабатывает', () => {
  const app = loadApp();
  const nodes = stubDom(app, [
    'assistant-key-input', 'assistant-key-save', 'assistant-key-modal',
  ]);
  nodes['assistant-key-input'].value = 'keyboard-key';
  nodes['assistant-key-modal'].hidden = false;
  app.context.bindEvents();

  nodes['assistant-key-input'].fire('keydown', { key: 'Enter', isComposing: true });
  assert.equal(app.sandbox.localStorage.getItem('youplanner.api_key'), null);
  assert.equal(nodes['assistant-key-modal'].hidden, false);

  nodes['assistant-key-input'].fire('keydown', { key: 'Enter' });
  assert.equal(app.sandbox.localStorage.getItem('youplanner.api_key'), 'keyboard-key');
  assert.equal(nodes['assistant-key-modal'].hidden, true);
});
