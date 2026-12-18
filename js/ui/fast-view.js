import { setHidden } from '../core/dom.js';
import { FAST_MAX_INPUT, FAST_VERSION, addFast, fastRemainingLabel, hasFastKey, loadFast, markFastDone, parseFastInput, setFast } from '../data/fast.js';
// Форма открыта кнопкой обычного экрана: 'add' или 'edit'. Первый запуск
// сюда не пишется — он выводится из отсутствия ключа. Иначе «ключ стёрли»
// и «форму ещё не закрыли» стали бы одним состоянием.
export let fastInitMode = null;
// Экран раздела: форма ввода или обычный экран. Признак первого запуска —
// loadFast() === null И ключа нет вовсе (hasFastKey()). Остаток 0 —
// существующий счётчик, и экран у него обычный: возмещать нечего, но
// добавлять и править есть что.
export function renderFastView() {
  const fast = loadFast();
  const mode = fastInitMode || (fast === null ? 'start' : null);

  setHidden('fast-init', mode === null);
  setHidden('fast-main', mode !== null || fast === null);

  if (mode !== null) {
    // Заголовок и «Отмена» зависят от случая: на первом запуске обычного
    // экрана ещё нет, и отменять нечего
    const title = document.querySelector('#fast-init .qaza-subtitle');
    if (title) {
      title.textContent = mode === 'add' ? 'Сколько дней добавить?'
        : mode === 'edit' ? 'Сколько дней осталось?'
          : 'Сколько дней нужно возместить?';
    }
    setHidden('fast-init-cancel', mode === 'start');

    // Сообщение об ошибке снимается при каждом открытии формы заново
    const note = document.getElementById('fast-init-note');
    if (note) note.textContent = '';

    // Ключ есть, но не разобрался — это НЕ первый запуск. Без предупреждения
    // «Сохранить» вызвало бы setFast(fast || {remaining: 0, …}) и молча
    // заменило бы неразбираемый счётчик с историей постов чистым значением.
    // Отказывать здесь нельзя: починить раздел иначе было бы нечем.
    if (note && fast === null && hasFastKey()) {
      note.textContent = 'Прежние данные счётчика уразы не читаются. '
        + 'Сохранение заменит их новыми: история отмеченных дней будет потеряна.';
    }
    return;
  }

  const label = document.getElementById('fast-remaining');
  if (label) label.textContent = fastRemainingLabel(fast.remaining);

  // При нулевом остатке «Возместить» гаснет: возмещённых постов не бывает
  // больше, чем дней к возмещению
  const done = document.getElementById('fast-done');
  if (done) done.disabled = fast.remaining <= 0;
}
// Открыть форму кнопкой обычного экрана
export function openFastForm(mode) {
  fastInitMode = mode;

  const field = document.getElementById('fast-init-value');
  if (field) field.value = '';
  renderFastView();
  if (field) field.focus();
}
export function onFastAdd() {
  openFastForm('add');
}
export function onFastEdit() {
  openFastForm('edit');
}
export function onFastInitCancel() {
  fastInitMode = null;
  renderFastView();
}
// Защита от двойного тапа (§118): без неё второй тап возмещал бы второй
// день, пока экран ещё не перерисовался. Кнопка гасится до результата;
// при отказе — оживает сразу, повторная попытка разрешена.
const FAST_DONE_LOCK_MS = 450;
let fastDoneProcessing = false;

// «Возместить 1 день». Кнопка при нулевом остатке погашена, но обработчик
// проверяет остаток сам: погашенная кнопка — подсказка, а не защита,
// и остаток не должен уйти в минус нажатием из консоли или скрипта.
export function onFastDone() {
  if (fastDoneProcessing) return;
  const fast = loadFast();
  if (!fast || fast.remaining <= 0) return;

  fastDoneProcessing = true;
  const done = document.getElementById('fast-done');
  if (done) done.disabled = true;

  let ok = false;
  try {
    ok = markFastDone(fast);
    if (ok) renderFastView();
  } finally {
    if (ok) {
      setTimeout(function () {
        fastDoneProcessing = false;
        renderFastView();
      }, FAST_DONE_LOCK_MS);
    } else {
      fastDoneProcessing = false;
      const retry = document.getElementById('fast-done');
      const current = loadFast();
      if (retry) retry.disabled = !current || current.remaining <= 0;
    }
  }
}
// «Сохранить» формы. Один обработчик на три случая: режим решает, что делать
// с введённым числом. Неверный ввод оставляет форму открытой — исправлять
// его здесь же, а не в обычном экране.
export function onFastInitSave() {
  const field = document.getElementById('fast-init-value');
  const note = document.getElementById('fast-init-note');
  const fast = loadFast();

  const mode = fastInitMode || (fast === null ? 'start' : null);
  if (mode === null) return;

  // Первый запуск и «Изменить счётчик» задают остаток целиком (≥ 0),
  // «Добавить уразу» — только прибавку (> 0, ноль не принимается)
  const value = parseFastInput(field ? field.value : '', mode === 'add' ? 'add' : 'counter');
  if (value === null) {
    if (note) {
      note.textContent = mode === 'add'
        ? 'Введите целое число больше нуля, не больше ' + FAST_MAX_INPUT + '.'
        : 'Введите целое число от 0 до ' + FAST_MAX_INPUT + '.';
    }
    return;
  }

  if (mode === 'add') {
    if (!addFast(fast, value)) return;
  } else {
    // Первого ключа ещё нет — заводим его здесь же
    if (!setFast(fast || { version: FAST_VERSION, remaining: 0, history: [] }, value)) return;
  }

  if (note) note.textContent = '';
  if (field) field.value = '';

  fastInitMode = null;
  renderFastView();
}

// Уход с экрана из switchAppView: незакрытая форма не переживает переход,
// возвращаться к наполовину заполненному полю незачем
export function resetFastForm() {
  fastInitMode = null;
}
