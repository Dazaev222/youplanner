/* Композиция Harness-маршрута (ТЗ U5.8): жизненный цикл Auth/device,
   подключение firebase-адаптера, чата и контроллера approvals, защита от
   устаревших ответов (generation), полная отписка на выходе.

   Импорты направлены только внутрь (index → модули); app.js импортирует
   mountHarness отсюда — циклов нет. Top-level код не трогает DOM: модуль
   безопасно загружается и в тестовой песочнице, mountHarness зовётся при
   входе на маршрут (ROUTE_RENDER в app.js).

   Публичный веб-конфиг Firebase проекта Bridge — источник:
   BR/служебное/get_web_config.py → BR/miniapp/firebase-config.js.
   Значения публичные по дизайну Firebase (apiKey — идентификатор
   приложения, доступ закрывают Rules RTDB и Auth). */

import { createApprovalController } from './approvals.js';
import { createAccessController } from './access.js';
import { createAccessView } from './access-view.js';
import { createChat, statusFor, FEEDBACK_LOADING_NOTE } from './chat.js';
import {
  UNKNOWN_OUTCOME_TEXT,
  VERIFICATION_LABEL,
  buildModelTaskParams,
  buildVerificationParams,
  createPendingCommandStore,
  createTaskSender,
  freezeSettingsSnapshot,
  textFromCommandParams,
} from './commands.js';
import {
  createHarnessFirebase,
  HARNESS_DEVICE_HEARTBEAT_MS,
  HARNESS_DEVICE_STALE_MS,
} from './firebase.js';
import {
  MODEL_CATALOG,
  createSettingsStore,
  defaultSettings,
} from './settings.js';
import { createSettingsView } from './settings-view.js';
import { mountHarnessViewport } from './viewport.js';

// Публичный веб-конфиг RTDB Bridge (см. шапку файла).
const BRIDGE_WEB_CONFIG = {
  apiKey: 'AIzaSyB_AynV8tFqanugavpWfiRDcE8bBiKlOHo',
  authDomain: 'telegram-claude-tunnel.firebaseapp.com',
  databaseURL: 'https://telegram-claude-tunnel-default-rtdb.europe-west1.firebasedatabase.app',
  projectId: 'telegram-claude-tunnel',
  storageBucket: 'telegram-claude-tunnel.firebasestorage.app',
  messagingSenderId: '869669207915',
  appId: '1:869669207915:web:70d14e8f6264451e77162e',
};

// Разрешённые ПК владельца. Расширение списка — по мере регистрации
// устройств (set_roles.py создаёт аккаунты устройств с deviceId).
const KNOWN_DEVICES = [
  { deviceId: 'pc-main-01', label: 'Домашний ПК' },
];

const HARNESS_STORAGE_KEYS = {
  device: 'harness.deviceId',
  ownerUid: 'harness.ownerUid',
  draftPrefix: 'harness.draft.',
};

// Пороги presence по умолчанию (U5.7): при отсутствии согласованного порога
// с BR — heartbeat 15с / устаревание 45с. Значения экспортированы из
// firebase.js и зафиксированы в отчёте.

function readStorage(storage, key, fallback) {
  try {
    return storage.getItem(key) || fallback;
  } catch (e) {
    return fallback;
  }
}

function writeStorage(storage, key, value) {
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
    return true;
  } catch (e) {
    return false;
  }
}

// Чтение/решение approvals всегда через актуальные сессию и токен; ошибка
// нормализуется адаптером. Ответы прошлой сессии отсекаются generation-гвардом:
// сессия сменилась до записи — запись не уходит, после записи — исход
// неизвестен. Оба случая это code 'timeout' (approvals.js перечитывает запись).
// Вынесено из mountHarness, чтобы тестироваться без DOM; getters вместо
// значений, потому что adapter/generation/destroyed переназначаются.
export function createApprovalIo({
  adapter, ownerUid, generation, destroyed, setConnection,
}) {
  return {
    read: async (approvalId) => {
      const gen = generation();
      const token = await adapter().getAccessToken();
      if (destroyed() || gen !== generation()) return { ok: false };
      if (!token) {
        // Без Bridge ID token RTDB вернёт 401 на URL без ?auth=. Таймер
        // подтверждений может вызвать read и после auth-required — гасим
        // сеть здесь, не полагаясь только на UI-состояние.
        setConnection('auth-expired');
        return { ok: false };
      }
      try {
        const result = await adapter().readApproval({
          ownerUid: ownerUid(), approvalId,
        });
        return (gen === generation() && !destroyed())
          ? result
          : { ok: false };
      } catch (err) {
        if (gen !== generation() || destroyed()) return { ok: false };
        if (err && err.code === 'auth') {
          setConnection('auth-expired');
        } else if (err && (err.code === 'network' || err.code === 'timeout')) {
          // 'timeout' — прерванное чтение: связь так же не подтверждена
          setConnection('offline');
        }
        return { ok: false, error: err ? err.message : 'ошибка' };
      }
    },
    decide: async (args) => {
      const gen = generation();
      const token = await adapter().getAccessToken();
      if (destroyed() || gen !== generation()) {
        const err = new Error('сессия сменилась');
        err.code = 'timeout';
        throw err;
      }
      if (!token) {
        setConnection('auth-expired');
        const err = new Error('Сессия недействительна — войдите снова.');
        err.code = 'auth';
        throw err;
      }
      await adapter().decideApproval({
        ownerUid: ownerUid(),
        approvalId: args.approvalId,
        decision: args.decision,
        etag: args.etag,
        serverTime: adapter().serverNow(),
      });
      if (gen !== generation() || destroyed()) {
        const err = new Error('сессия сменилась');
        err.code = 'timeout';
        throw err;
      }
      return { ok: true };
    },
  };
}

// Единый безопасный запуск фоновых сессионных операций: ошибка (включая
// отказ access или сети) не должна становиться unhandled rejection. Возвращает
// обещание результата, чтобы вызывающий мог дождаться при необходимости.
export function runSessionTask(task, onError) {
  return Promise.resolve()
    .then(task)
    .catch((err) => {
      if (typeof onError === 'function') onError(err);
      return null;
    });
}

export async function bootstrapHarnessSession({
  getAccount, getAccessToken, onAuthenticated, onAuthRequired,
}) {
  if (!getAccount()) {
    if (typeof onAuthRequired === 'function') onAuthRequired();
    return false;
  }
  let token = await getAccessToken();
  if (!token && getAccount()) {
    // Конкурентный refresh мог сохранить токен уже после того, как этот
    // вызов получил null. Повторное чтение видит state.token без новой сети.
    token = await getAccessToken();
  }
  if (!token || !getAccount()) {
    if (typeof onAuthRequired === 'function') onAuthRequired();
    return false;
  }
  if (typeof onAuthenticated === 'function') onAuthenticated(token);
  return true;
}

export function mountHarness({ onBack } = {}) {
  /* --- Элементы ------------------------------------------------------------- */

  const view = document.getElementById('harness-view');
  if (!view) return { unmount() {} };

  const el = {
    view,
    presence: document.getElementById('harness-presence'),
    scroller: document.getElementById('harness-messages'),
    // Лента — ol с классом (U5.2), не с id: берём селектором внутри экрана
    list: view.querySelector('.harness-message-list'),
    announcer: document.getElementById('harness-announcer'),
    newMessages: document.getElementById('harness-new-messages'),
    pendingChip: document.getElementById('harness-pending'),
    feedback: document.getElementById('harness-feedback'),
    form: document.getElementById('harness-form'),
    input: document.getElementById('harness-input'),
    send: document.getElementById('harness-send'),
    dialog: document.getElementById('harness-approval'),
    dialogTitle: document.getElementById('harness-approval-title'),
    dialogSummary: document.getElementById('harness-approval-summary'),
    // Подэкран «Настройки модели» (F6.2): панель чата и панель настроек
    chatPanel: document.getElementById('harness-chat-panel'),
    settingsView: document.getElementById('harness-settings-view'),
    settingsTitle: document.getElementById('harness-settings-title'),
    openSettings: document.getElementById('harness-open-settings'),
    settingsBack: document.getElementById('harness-settings-back'),
    // Явный повтор отправки с неизвестным исходом (F6.3.11)
    retrySend: document.getElementById('harness-retry-send'),
  };
  if (el.dialog) {
    el.counter = el.dialog.querySelector('.harness-approval-counter');
    el.facts = el.dialog.querySelector('.harness-approval-facts');
    el.arguments = el.dialog.querySelector('.harness-approval-arguments');
    el.stateLine = el.dialog.querySelector('.harness-approval-state');
    el.approveBtn = el.dialog.querySelector('.harness-approve');
    el.rejectBtn = el.dialog.querySelector('.harness-reject');
    el.collapseBtn = el.dialog.querySelector('.harness-collapse');
  }
  const backButton = view.querySelector('.harness-head .harness-icon-btn[aria-label="Назад"]');
  const menuButton = view.querySelector('.harness-head .harness-icon-btn[aria-label="Меню ПК"]');

  const storage = (typeof localStorage !== 'undefined') ? localStorage : null;

  /* --- Состояние маршрута ------------------------------------------------------ */

  let destroyed = false;
  let generation = 0;           // защита от устаревших async-ответов
  let adapter = null;
  let deviceMenu = null;        // открытый пункт меню устройств
  let presenceTimer = 0;
  let layoutFrame = 0;
  let settingsOpen = false;     // подэкран «Настройки модели» (F6.2.8)
  let chat = null;
  let approvals = null;
  let settings = null;          // контроллер DOM-формы настроек (F6.2)
  let viewport = null;
  // A7 access-v1: контроллер политики (валидация/CAS/билдер) и его DOM.
  // Пересоздаются на каждую сессию (owner/device), гасятся на logout/unmount.
  let accessController = null;
  let accessView = null;
  let resubscribeScheduled = false;
  let authRequired = false;        // форма входа уже показана, не пересоздаём
  const unsubscribes = [];
  const listeners = [];
  // Модель ленты: команды по commandId, статусы по execution/result.
  const feed = { commands: new Map(), executions: new Map(), results: new Map() };
  const statusNodes = new Map();   // commandId → узел статуса в карточке

  /* --- Отправка: sender + pending-made (F6.3) -------------------------------------------
     sender строится на адаптере; pending-хранилище пересоздаётся на сессию
     (ключ по owner/device). Кнопка повтора видна только при живом pending. */

  let pendingStore = null;
  let sender = null;

  function pendingExists() {
    return Boolean(pendingStore && pendingStore.load());
  }

  function renderPendingButton() {
    if (el.retrySend) el.retrySend.hidden = !pendingExists();
  }

  sender = createTaskSender({
    makeCommand: (args) => adapter.makeCommand(args),
    sendCommand: (made) => adapter.sendCommand(made),
    readCommand: (path) => adapter.readCommand(path),
    pending: {
      save: (made) => {
        const saved = pendingStore ? pendingStore.save(made) : false;
        renderPendingButton();
        return saved;
      },
      load: () => (pendingStore ? pendingStore.load() : null),
      clear: () => { if (pendingStore) pendingStore.clear(); renderPendingButton(); },
    },
    now: () => (adapter ? adapter.serverNow() : Date.now()),
  });

  // Снимок активных настроек: активная запись store или defaults. Вызывается
  // синхронно в sendTask ДО первого await (F6.3.7).
  function activeSettingsSnapshot() {
    if (settingsStore) {
      const active = settingsStore.getActive();
      if (active) return freezeSettingsSnapshot(active);
    }
    return freezeSettingsSnapshot(defaultSettings(MODEL_CATALOG));
  }

  function announce(text) {
    if (!destroyed && el.announcer) el.announcer.textContent = String(text || '');
  }

  /* --- Чат ---------------------------------------------------------------------- */

  chat = createChat({
    elements: {
      list: el.list,
      scroller: el.scroller,
      input: el.input,
      send: el.send,
      newMessages: el.newMessages,
      feedback: el.feedback,
      announcer: el.announcer,
    },
    deps: {
      deviceId: readStorage(storage, HARNESS_STORAGE_KEYS.device, KNOWN_DEVICES[0].deviceId),
      draftStore: {
        get(deviceId) {
          return readStorage(storage, HARNESS_STORAGE_KEYS.draftPrefix + deviceId, '');
        },
        set(deviceId, value) {
          writeStorage(storage, HARNESS_STORAGE_KEYS.draftPrefix + deviceId, value);
        },
      },
      onSend: (text) => sendTask(text),
      announce,
    },
  });

  // Начальное состояние ленты — loading (U5.7): до первого snapshot узла
  // команд поле обратной связи показывает «Загружаем задачи…».
  if (el.feedback) {
    el.feedback.textContent = FEEDBACK_LOADING_NOTE;
    el.feedback.hidden = false;
  }

  /* --- Подтверждения ---------------------------------------------------------------- */

  approvals = createApprovalController({
    elements: {
      dialog: el.dialog,
      title: el.dialogTitle,
      counter: el.counter,
      summary: el.dialogSummary,
      facts: el.facts,
      arguments: el.arguments,
      stateLine: el.stateLine,
      approveBtn: el.approveBtn,
      rejectBtn: el.rejectBtn,
      collapseBtn: el.collapseBtn,
    },
    deps: {
      ...createApprovalIo({
        adapter: () => adapter,
        ownerUid: () => ownerUid(),
        generation: () => generation,
        destroyed: () => destroyed,
        setConnection: (value) => approvals.setConnection(value),
      }),
      serverNow: () => (adapter ? adapter.serverNow() : Date.now()),
      timers: { setTimeout, clearTimeout },
      // Открытие dialog: сначала blur ввода (черновик остаётся в поле),
      // фокус в textarea автоматически не возвращается (F6.1.9).
      beforeOpen: () => {
        const active = document.activeElement;
        if (active && typeof active.blur === 'function' &&
            active !== document.body && !destroyed) {
          active.blur();
        }
      },
      isVisible: () => !destroyed && !view.hidden &&
        document.visibilityState !== 'hidden' && !settingsOpen,
      onQueueChanged: (count) => {
        if (!el.pendingChip) return;
        el.pendingChip.hidden = count === 0;
        el.pendingChip.textContent = 'Ожидают подтверждения: ' + count;
      },
      announce,
    },
  });

  /* --- Настройки модели (F6.2) ------------------------------------------------------------ */

  // Хранилище настроек создаётся на сессию (ключ содержит ownerUid/deviceId,
  // смешивание владельцев исключено). View создаётся один раз на маршрут.
  let settingsStore = null;
  let settingsLoadNotice = '';
  settings = createSettingsView({
    elements: {
      view: el.settingsView,
      form: document.getElementById('harness-settings-form'),
      title: el.settingsTitle,
      provider: document.getElementById('harness-provider'),
      model: document.getElementById('harness-model'),
      capabilities: document.getElementById('harness-capabilities'),
      reasoning: document.getElementById('harness-reasoning'),
      reasoningHelp: document.getElementById('harness-reasoning-help'),
      temperature: document.getElementById('harness-temperature'),
      temperatureValue: document.getElementById('harness-temperature-value'),
      temperatureHelp: document.getElementById('harness-temperature-help'),
      context: document.getElementById('harness-context'),
      contextValue: document.getElementById('harness-context-value'),
      contextHelp: document.getElementById('harness-context-help'),
      outputLimit: document.getElementById('harness-output-limit'),
      outputLimitValue: document.getElementById('harness-output-limit-value'),
      personaName: document.getElementById('harness-persona-name'),
      personaContext: document.getElementById('harness-persona-context'),
      personaStyle: document.getElementById('harness-persona-style'),
      status: document.getElementById('harness-settings-status'),
      error: document.getElementById('harness-settings-error'),
      saveBtn: document.getElementById('harness-settings-save'),
      discardBtn: document.getElementById('harness-settings-discard'),
    },
    deps: {
      catalog: MODEL_CATALOG,
      doc: document,
      getActive: () => (settingsStore ? settingsStore.getActive() : null),
      getDefault: () => defaultSettings(MODEL_CATALOG),
      save: (next) => (settingsStore
        ? settingsStore.save(next)
        : { ok: false, reason: 'storage' }),
      isOffline: () =>
        (typeof navigator !== 'undefined' && navigator.onLine === false),
      announce,
      onDirty: () => { /* dirty отслеживается внутри view (requestBack) */ },
      onBack: () => closeSettings(),
      clearActive: () => {
        if (settingsStore) settingsStore.clearMemory();
        settingsStore = null;
        settingsLoadNotice = '';
      },
      getLoadNotice: () => settingsLoadNotice,
    },
  });

  function openSettings() {
    if (destroyed || !el.settingsView || !el.chatPanel) return;
    settingsOpen = true;
    el.chatPanel.hidden = true;
    el.settingsView.hidden = false;
    settings.open();
  }

  function closeSettings() {
    if (destroyed || !el.settingsView || !el.chatPanel) return;
    settingsOpen = false;
    el.settingsView.hidden = true;
    el.chatPanel.hidden = false;
  }

  bind(el.openSettings, 'click', function () {
    openSettings();
  });
  bind(el.settingsBack, 'click', function () {
    // dirty → view показывает inline-блок и не возвращает; иначе — возврат.
    settings.requestBack();
  });

  // storage-событие другой вкладки: конфликт без затирания ввода (F6.2.7).
  bind(window, 'storage', function (event) {
    if (destroyed || !settingsStore || !event) return;
    if (event.key !== settingsStore.key()) return;
    const applied = settingsStore.applyExternal(event.newValue);
    settings.onExternalChange(applied);
  });

  /* --- Сессия --------------------------------------------------------------------------- */

  function ownerUid() {
    if (!adapter) return '';
    const account = adapter.getAccount();
    const stored = readStorage(storage, HARNESS_STORAGE_KEYS.ownerUid, '');
    return stored || (account ? account.uid : '');
  }

  function currentDeviceId() {
    const known = KNOWN_DEVICES.some((d) => d.deviceId === storedDevice);
    return known ? storedDevice : KNOWN_DEVICES[0].deviceId;
  }

  let storedDevice = readStorage(storage, HARNESS_STORAGE_KEYS.device, KNOWN_DEVICES[0].deviceId);

  function clearSubscriptions() {
    while (unsubscribes.length) {
      const off = unsubscribes.pop();
      try {
        off();
      } catch (e) { /* отписка не должна ронять выход */ }
    }
  }

  function clearPresenceTimer() {
    if (presenceTimer) {
      clearInterval(presenceTimer);
      presenceTimer = 0;
    }
  }

  function setPresence(text) {
    if (el.presence) el.presence.textContent = text;
  }

  let lastPresence = null;

  // Presence не равен подключению телефона: статус только по свежему
  // heartbeat агента (U5.7). Нет достоверного времени — «Состояние ПК неизвестно».
  function renderPresence(snapshot) {
    lastPresence = snapshot;
    const label = KNOWN_DEVICES.find((d) => d.deviceId === currentDeviceId());
    const name = label ? label.label : currentDeviceId();
    const data = snapshot && typeof snapshot === 'object' ? snapshot : null;
    const heartbeatAt = data ? Number(data.heartbeatAt) : 0;
    if (!data || !Number.isFinite(heartbeatAt) || heartbeatAt <= 0) {
      setPresence(name + ' · Состояние ПК неизвестно');
      return;
    }
    const age = adapter.serverNow() - heartbeatAt;
    const fresh = age >= 0 && age <= HARNESS_DEVICE_STALE_MS;
    if (fresh) {
      setPresence(name + ' · На связи');
    } else {
      const when = new Date(heartbeatAt).toISOString().replace('T', ' ').slice(0, 16);
      setPresence(name + ' · Нет связи · был ' + when + ' UTC');
    }
    // У отсутствующего устройства отправка выключена и выбор ПК подсвечен
    // (U5.7). Пока heartbeat неизвестен, поле не блокируем: команда всё
    // равно встанет в очередь с честным статусом «Записано в облако».
    if (el.input && el.send && adapter.getAccount()) {
      const locked = !fresh;
      el.input.disabled = locked;
      el.send.disabled = locked || chat.isSending();
    }
  }

  // A7.2.7: auth_revoked — токен отозван, SSE-поток не восстановится сам.
  // Refresh токена и ПЕРЕСОЗДАНИЕ подписок; на logout/generation гасится.
  function scheduleResubscribe() {
    if (resubscribeScheduled || destroyed) return;
    resubscribeScheduled = true;
    const gen = generation;
    const hadTransport = Boolean(accessController);
    const finish = async function () {
      try {
        const ready = await refreshSession();
        // refreshSession сама поднимает транспорт, если его не было; иначе
        // auth_revoked требует пересоздать именно SSE-потоки.
        if (ready && hadTransport && !destroyed && gen === generation) {
          subscribeAll();
        }
      } finally {
        resubscribeScheduled = false;
      }
    };
    Promise.resolve().then(finish, finish);
  }

  function subscribeAll() {
    clearSubscriptions();
    const gen = generation;
    const uid = ownerUid();
    const deviceId = currentDeviceId();

    // Узкие подписки только своего среза (U5.8). Каждая проверяет generation:
    // ответ прошлой сессии не должен трогать интерфейс. auth_revoked —
    // пересоздание потока после refresh токена (A7.2.7); обычный разрыв SSE
    // RTDB переподключает сам.
    const bind = (spec, handler) => {
      try {
        unsubscribes.push(adapter.subscribe(spec, (data) => {
          if (destroyed || gen !== generation) return;
          handler(data || {});
        }, (error) => {
          if (destroyed || gen !== generation) return;
          if (error && error.code === 'auth_revoked') scheduleResubscribe();
        }));
      } catch (e) {
        announce('Подписка недоступна: ' + (e && e.message ? e.message : 'ошибка'));
      }
    };

    bind({ kind: 'commands', ownerUid: uid, deviceId }, (data) => {
      const previous = feed.commands;
      feed.commands = new Map(Object.entries(data));
      // Карточка с неизвестным исходом сохраняется, пока исход не подтверждён
      // сервером (F6.3.11): единственный ID не исчезает из ленты.
      for (const [id, card] of previous) {
        if (card.outcomeUnknown && !feed.commands.has(id)) {
          feed.commands.set(id, card);
        }
      }
      // Подтверждённая запись снимает pending-повтор.
      if (pendingStore) {
        const rec = pendingStore.load();
        if (rec && feed.commands.has(rec.commandId)) pendingStore.clear();
      }
      renderFeed();
    });
    bind({ kind: 'executions', ownerUid: uid, deviceId }, (data) => {
      feed.executions = new Map(Object.entries(data));
      renderFeed();
    });
    bind({ kind: 'results', ownerUid: uid, deviceId }, (data) => {
      feed.results = new Map(Object.entries(data));
      renderFeed();
    });
    bind({ kind: 'approvals', ownerUid: uid }, (data) => {
      const items = Object.values(data).filter((item) => item && item.approvalId);
      approvals.applySnapshot(items);
    });
    // A7.2/A7.9: два новых узла access-v1 по owner/device; presence дополнительно
    // feeding в контроллер доступа (agentSessionId сравнивается с ack).
    bind({ kind: 'access_policy', ownerUid: uid, deviceId }, (data) => {
      if (accessController) accessController.observePolicy(data);
    });
    bind({ kind: 'access_status', ownerUid: uid, deviceId }, (data) => {
      if (accessController) accessController.observeStatus(data);
    });
    bind({ kind: 'presence', ownerUid: uid, deviceId }, (data) => {
      if (accessController) accessController.observePresence(data);
      renderPresence(data);
    });

    presenceTimer = setInterval(function () {
      if (destroyed || gen !== generation) return;
      // Пересчёт «осталось» и presence по серверному времени.
      renderPresence(lastPresence);
    }, HARNESS_DEVICE_HEARTBEAT_MS);
  }

  /* --- Лента ---------------------------------------------------------------------------- */

  function feedMessages() {
    const commands = [...feed.commands.values()]
      .filter((cmd) => cmd && cmd.commandId)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return commands.map((cmd) => {
      const execution = feed.executions.get(cmd.commandId) || null;
      const result = feed.results.get(cmd.commandId) || null;
      // Неизвестный исход отправки — честный статус, не «Записано в облако».
      const status = cmd.outcomeUnknown
        ? { text: UNKNOWN_OUTCOME_TEXT }
        : statusFor({ command: true, execution, result });
      // model_task → actions[].params.text; проверочный — метка режима;
      // legacy params.task — только отображение старых записей (F6.3.10).
      const text = textFromCommandParams(cmd.params, cmd.type);
      return {
        id: cmd.commandId,
        role: 'owner',
        text,
        at: cmd.createdAt,
        status: status.text,
      };
    });
  }

  function renderFeed() {
    const messages = feedMessages();
    // Гвард «ничего не изменилось»: presence/executions приходят часто,
    // и перерисовывать окно ленты из-за статуса «осталось» не нужно.
    const current = chat.messages();
    const same = current.length === messages.length && current.every((msg, i) =>
      msg.id === messages[i].id && msg.status === messages[i].status);
    if (!same) {
      chat.setMessages(messages);
      statusNodes.clear();
    }
  }

  /* --- Отправка задачи (P2.3, F6.3) --------------------------------------------------------------- */

  // Общий путь отправки для обычной задачи и проверочного режима. Карточка
  // появляется по commandId до сети; исход отправки разрешается через
  // sender (pending ДО PUT, чтение того же path/digest при потере ответа).
  async function dispatchTask({ text, params }) {
    if (destroyed) throw new Error('экран закрыт');
    if (!adapter.getAccount()) {
      const err = new Error('нужен вход владельца');
      err.code = 'auth';
      throw err;
    }
    const gen = generation;
    const token = await adapter.getAccessToken();
    if (destroyed || gen !== generation) throw new Error('сессия сменилась');
    if (!token) {
      // Без Bridge ID token PUT ушёл бы без ?auth= и получил 401. Сессия
      // переводится в auth-expired, sender.send не вызывается вовсе.
      enterAuthRequired();
      const err = new Error('Сессия недействительна — войдите снова.');
      err.code = 'auth';
      throw err;
    }
    const result = await sender.send({
      ownerUid: ownerUid(),
      deviceId: currentDeviceId(),
      type: 'run_task',
      params,
      serverTime: adapter.serverNow(),
      onMade: (made) => {
        feed.commands.set(made.commandId, made.payload);
        chat.appendMessage({
          id: made.commandId,
          role: 'owner',
          text,
          at: made.payload.createdAt,
          status: 'Отправляется',
        });
      },
    });
    if (result.ok) {
      if (destroyed || gen !== generation) {
        return { ok: true, commandId: result.commandId };
      }
      // «Записано в облако»: статус показываем сразу, уточнит подписка.
      const card = feed.commands.get(result.commandId);
      if (card) card.writtenToCloud = true;
      renderFeed();
      return { ok: true, commandId: result.commandId };
    }
    if (destroyed || gen !== generation) {
      throw result.error || new Error('сессия сменилась');
    }
    if (result.outcomeUnknown) {
      // Неизвестный исход: карточка остаётся, единственный ID не удаляется
      // (F6.3.11); черновик сохраняется наверху (chat.trySend).
      const card = feed.commands.get(result.commandId);
      if (card) card.outcomeUnknown = true;
      renderFeed();
      renderPendingButton();
      const err = new Error(UNKNOWN_OUTCOME_TEXT);
      err.code = 'unknown-outcome';
      throw err;
    }
    // Достоверный отказ (записи нет на сервере): адресная причина, текст
    // задачи остаётся черновиком; pending сохранён для явного повтора.
    feed.commands.delete(result.commandId);
    renderFeed();
    throw result.error || new Error('не удалось отправить задачу');
  }

  async function sendTask(text) {
    // Снимок активных настроек и access фиксируются синхронно, до первого
    // асинхронного шага создания команды (F6.3.7, A7.4.8): изменение настроек
    // или режима доступа сразу после «Отправить» не меняет payload/digest
    // уже созданной задачи; следующая задача возьмёт новые снимки.
    // Без свежего совпавшего ack отправка запрещена (A7.4.8/A7.9.1).
    const snapshot = activeSettingsSnapshot();
    const accessSnapshot = accessForCommand();
    if (!accessSnapshot.ok) {
      const err = new Error(accessRefusalText(accessSnapshot.reason));
      err.code = 'access';
      throw err;
    }
    const params = buildModelTaskParams({
      text: String(text),
      settings: snapshot,
      access: accessSnapshot.access,
    });
    return dispatchTask({ text: String(text), params });
  }

  // Проверочный режим (метка «Проверка контура — запись строки» в меню
  // устройств): ровно fixture контракта + access протокола access-v1,
  // не ответ модели и не обычный чат.
  async function sendVerification() {
    const accessSnapshot = accessForCommand();
    if (!accessSnapshot.ok) {
      const err = new Error(accessRefusalText(accessSnapshot.reason));
      err.code = 'access';
      throw err;
    }
    return dispatchTask({
      text: VERIFICATION_LABEL,
      params: buildVerificationParams(accessSnapshot.access),
    });
  }

  // Явный повтор по кнопке: readCommand того же path/digest, затем — только
  // если записи достоверно нет — повтор ТОГО ЖЕ made (F6.3.11).
  async function retryPendingSend() {
    if (destroyed || !sender) return;
    if (el.retrySend) el.retrySend.disabled = true;
    try {
      const result = await sender.retry();
      if (result.ok) {
        const card = feed.commands.get(result.commandId);
        if (card) card.writtenToCloud = true;
        renderFeed();
        announce('Отправка подтверждена: ' + result.commandId);
        return;
      }
      if (result.reason === 'expired') {
        if (pendingStore) pendingStore.clear();
        announce('Срок команды истёк — повтор этого ID невозможен');
        return;
      }
      if (result.outcomeUnknown) {
        announce(UNKNOWN_OUTCOME_TEXT);
        return;
      }
    } finally {
      if (el.retrySend) el.retrySend.disabled = false;
      renderPendingButton();
    }
  }

  /* --- Панель входа (auth-expired) ------------------------------------------------------------ */

  let authBox = null;

  function removeAuthPanel() {
    if (authBox && authBox.parentNode) authBox.parentNode.removeChild(authBox);
    authBox = null;
  }

  function renderAuthPanel(message) {
    removeAuthPanel();
    if (destroyed || !el.list) return;
    const box = document.createElement('div');
    box.className = 'harness-auth';

    const title = document.createElement('p');
    title.textContent = message ||
      'Подтверждения и команды доступны после входа владельца в Firebase проекта Bridge.';

    const email = document.createElement('input');
    email.type = 'email';
    email.id = 'harness-auth-email';
    email.placeholder = 'Email владельца';
    email.autocomplete = 'username';

    const password = document.createElement('input');
    password.type = 'password';
    password.id = 'harness-auth-password';
    password.placeholder = 'Пароль';
    password.autocomplete = 'current-password';

    const error = document.createElement('p');
    error.id = 'harness-auth-error';

    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Войти';

    button.addEventListener('click', async function () {
      const gen = generation;
      error.textContent = '';
      button.disabled = true;
      try {
        const account = await adapter.signIn(email.value, password.value);
        writeStorage(storage, HARNESS_STORAGE_KEYS.ownerUid, account.uid);
        if (destroyed || gen !== generation) return;
        removeAuthPanel();
        approvals.setConnection('online');
        startSession();
      } catch (err) {
        if (gen !== generation || destroyed) return;
        // Пароль и токены в текст ошибки не попадают (redact адаптера).
        error.textContent = (err && err.message) ? err.message : 'Вход не удался';
        button.disabled = false;
      }
    });

    box.appendChild(title);
    box.appendChild(email);
    box.appendChild(password);
    box.appendChild(error);
    box.appendChild(button);
    el.list.appendChild(box);
    authBox = box;
  }

  /* --- Меню устройств ------------------------------------------------------------------------- */

  function closeDeviceMenu() {
    if (deviceMenu && deviceMenu.parentNode) {
      deviceMenu.parentNode.removeChild(deviceMenu);
    }
    deviceMenu = null;
    if (menuButton) menuButton.setAttribute('aria-expanded', 'false');
  }

  function openDeviceMenu() {
    if (destroyed || deviceMenu || !menuButton) return;
    const menu = document.createElement('div');
    menu.className = 'harness-device-menu';
    const rect = menuButton.getBoundingClientRect();
    menu.style.top = (rect.bottom + 4) + 'px';
    menu.style.right =
      Math.max(8, document.documentElement.clientWidth - rect.right) + 'px';

    for (const device of KNOWN_DEVICES) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'harness-device-item';
      const selected = device.deviceId === currentDeviceId();
      item.textContent = device.label + (selected ? ' · выбран' : '');
      const presence = document.createElement('span');
      presence.className = 'harness-device-presence';
      presence.textContent = (lastPresence &&
        Number(lastPresence.heartbeatAt) > 0 &&
        adapter.serverNow() - Number(lastPresence.heartbeatAt) <= HARNESS_DEVICE_STALE_MS)
        ? 'На связи'
        : 'Состояние ПК неизвестно';
      item.appendChild(presence);
      item.addEventListener('click', function () {
        storedDevice = device.deviceId;
        writeStorage(storage, HARNESS_STORAGE_KEYS.device, device.deviceId);
        closeDeviceMenu();
        startSession();   // смена ПК: свежие подписки и свежее чтение
      });
      menu.appendChild(item);
    }

    // Проверочный режим контракта (F6.3): явная метка, отдельный от
    // обычного чата путь — записывает строку-заглушку через агента.
    const verification = document.createElement('button');
    verification.type = 'button';
    verification.className = 'harness-device-item';
    verification.textContent = VERIFICATION_LABEL;
    verification.addEventListener('click', function () {
      closeDeviceMenu();
      // Отказ access/сети — штатный исход проверки, а не unhandled rejection:
      // показываем причину в ленте и оставляем экран рабочим.
      runSessionTask(sendVerification, function (err) {
        announce(err && err.message ? err.message : 'Проверка контура не выполнена');
      });
    });
    menu.appendChild(verification);

    view.appendChild(menu);
    deviceMenu = menu;
    menuButton.setAttribute('aria-expanded', 'true');
  }

  /* --- Геометрия dialog (U5.5.3, F6.1.9) ---------------------------------------------------------- */

  function layoutDialog() {
    layoutFrame = 0;
    if (destroyed || !el.dialog || !el.dialog.open) return;
    const inputRow = el.form ? el.form.querySelector('.harness-input-row') : null;
    if (!inputRow) return;
    const rowRect = inputRow.getBoundingClientRect();
    if (!rowRect || rowRect.width <= 0) return;
    const doc = document.documentElement;
    const clientWidth = doc.clientWidth;
    const clientHeight = doc.clientHeight;
    const bottomEdge = rowRect.top - 8;   // нижний край карточки: верх поля − 8px
    // Одна система layout-координат: видимый верх — vv.offsetTop, DOMRect поля
    // в тех же client-координатах; offsetTop второй раз не прибавляется.
    const vv = window.visualViewport;
    const visibleTop = (vv && Number.isFinite(Number(vv.offsetTop)))
      ? Number(vv.offsetTop) : 0;
    // Без константного минимума высоты (старый Math.max с 120 убран):
    // max-height ограничена реальным доступным местом; нехватка места не
    // выталкивает кнопки — карточка сжимается и прокручивается.
    const availableHeight = Math.max(0, bottomEdge - (visibleTop + 8));
    // Ширина = min(ширина колонки чата − 32px, 560px), центр колонки.
    const columnWidth = Math.min(clientWidth, 760);
    const width = Math.min(columnWidth - 32, 560);
    const columnLeft = Math.max(0, (clientWidth - columnWidth) / 2);
    const left = columnLeft + (columnWidth - width) / 2;
    el.dialog.style.left = Math.round(left) + 'px';
    el.dialog.style.width = Math.round(width) + 'px';
    el.dialog.style.maxHeight = Math.round(availableHeight) + 'px';
    el.dialog.style.top = 'auto';
    el.dialog.style.bottom =
      Math.max(0, Math.round(clientHeight - bottomEdge)) + 'px';
    el.dialog.style.margin = '0';
  }

  function scheduleDialogLayout() {
    if (layoutFrame || destroyed) return;
    layoutFrame = requestAnimationFrame(function () {
      layoutFrame = 0;
      layoutDialog();
    });
  }

  /* --- Проводка событий ------------------------------------------------------------------------- */

  function bind(target, type, handler, options) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, options);
    listeners.push([target, type, handler, options]);
  }

  bind(el.form, 'submit', function (event) {
    event.preventDefault();
    chat.trySend();
  });
  bind(el.input, 'input', function () {
    chat.autosize();
    chat.saveDraft();
    scheduleDialogLayout();   // высота dock изменилась — пересчёт привязки
  });

  bind(el.newMessages, 'click', function () {
    el.newMessages.hidden = true;
    el.scroller.scrollTop = el.scroller.scrollHeight;
  });
  bind(el.pendingChip, 'click', function () {
    approvals.open();
    scheduleDialogLayout();
  });
  bind(el.retrySend, 'click', function () {
    retryPendingSend();
  });
  bind(backButton, 'click', function () {
    if (typeof onBack === 'function') onBack();
  });
  bind(menuButton, 'click', function () {
    if (deviceMenu) closeDeviceMenu();
    else openDeviceMenu();
  });

  // Решения: кнопки контроллера напрямую, dialog cancel/Escape и тап по
  // backdrop — только сворачивание представления, без записей (U5.5.6).
  bind(el.approveBtn, 'click', function () { approvals.decide('approved'); });
  bind(el.rejectBtn, 'click', function () { approvals.decide('rejected'); });
  bind(el.collapseBtn, 'click', function () {
    approvals.collapse();
  });
  bind(el.dialog, 'cancel', function (event) {
    // Escape/native cancel: закрыть вид, НЕ записав rejected/approved.
    event.preventDefault();
    approvals.collapse();
  });
  bind(el.dialog, 'click', function (event) {
    // Backdrop определяем по координатам за границами карточки: клики по
    // пустому месту внутри диалога отказом не считаются (U5.5.6).
    if (event.target === el.dialog) {
      approvals.collapse();
    }
  });
  bind(el.dialog, 'close', function () {
    scheduleDialogLayout();
    // Возврат фокуса на плашку очереди, если она видна (U5.5.5); в поле
    // ввода фокус не возвращается принудительно.
    if (el.pendingChip && !el.pendingChip.hidden &&
        typeof el.pendingChip.focus === 'function') {
      el.pendingChip.focus();
    }
  });

  // Viewport: клавиатура/поворот — единый владелец геометрии (F6.1) пишет
  // переменные на #app и зовёт onLayout; позиция диалога пересчитывается
  // после обновлённой геометрии, вторым viewport-компенсатором не заводится.
  bind(window, 'resize', scheduleDialogLayout);
  bind(window, 'orientationchange', scheduleDialogLayout);

  // Возврат из фона и reconnect: свежее чтение approvals, повторная
  // проверка дедлайна до разблокировки (U5.6.7) и перечитывание обоих
  // узлов доступа — policy/status (A7.9.1).
  bind(document, 'visibilitychange', async function () {
    if (destroyed || document.visibilityState !== 'visible') return;
    const gen = generation;
    const hadTransport = Boolean(accessController);
    const ready = await refreshSession();
    if (!ready || gen !== generation || destroyed) return;
    // refreshSession уже подняла полный транспорт, если его не было.
    if (!hadTransport) return;
    await refreshApprovals();
    if (accessController && gen === generation && !destroyed) {
      accessController.refresh().catch(function () { /* честный статус */ });
    }
  });
  bind(window, 'online', function () {
    runSessionTask(refreshSession);
  });
  bind(window, 'offline', function () {
    approvals.setConnection('offline');
  });

  /* --- Доступ к ПК (A7.3, A7.4.8) ---------------------------------------------------------------- */

  // Контроллер доступа по owner/device текущей сессии + DOM-группа в
  // настройках. mount ТОЛЬКО читает (A7.3.7): существующий unrestricted
  // никогда не затирается safe автоматически.
  function createAccess() {
    destroyAccess();
    accessController = createAccessController({
      transport: {
        readPolicy: ({ ownerUid, deviceId }) =>
          adapter.readAccessPolicy({ ownerUid, deviceId }),
        readStatus: ({ ownerUid, deviceId }) =>
          adapter.readAccessStatus({ ownerUid, deviceId }),
        writePolicy: ({ ownerUid, deviceId, expectedEtag, policy }) =>
          adapter.writeAccessPolicy({ ownerUid, deviceId, expectedEtag, policy }),
      },
      ownerUid: ownerUid(),
      deviceId: currentDeviceId(),
      serverNow: () => adapter.serverNow(),
    });
    accessView = createAccessView({
      elements: {
        form: document.getElementById('harness-settings-form'),
        chatHead: view.querySelector('.harness-head'),
      },
      deps: {
        doc: document,
        controller: accessController,
        isOffline: () =>
          (typeof navigator !== 'undefined' && navigator.onLine === false),
        isAuthOk: () => !destroyed && Boolean(adapter && adapter.getAccount()),
        announce,
        openSettings,
        serverNow: () => adapter.serverNow(),
      },
    });
    accessView.mount();
  }

  function destroyAccess() {
    if (accessView) {
      accessView.destroy();
      accessView = null;
    }
    if (accessController) {
      accessController.destroy();
      accessController = null;
    }
  }

  // A7.4.8: снимок access для команды — ТОЛЬКО от свежего совпавшего ack
  // (state=applied, версии и requestId равны, updatedAt/heartbeat ≤ 30 с,
  // agentSessionId presence совпадает с ack). Вызывается СИНХРОННО в
  // sendTask/sendVerification до первого await — фиксируется одновременно
  // со settings; неизвестная политика — запрет отправки.
  function accessForCommand() {
    if (!accessController) return { ok: false, reason: 'no-status' };
    return accessController.buildCommandAccess();
  }

  function accessRefusalText(reason) {
    if (reason === 'not-applied' || reason === 'version-mismatch' ||
        reason === 'policy-mismatch') {
      return 'ПК ещё не подтвердил выбранный режим доступа — задача не отправлена';
    }
    if (reason === 'stale-status' || reason === 'stale-presence' ||
        reason === 'session-mismatch' || reason === 'no-status') {
      return 'Нет свежего подтверждения от ПК (сессия/heartbeat) — задача не отправлена';
    }
    return 'Режим доступа ПК неизвестен — задача не отправлена';
  }

  /* --- Жизненный цикл сессии ---------------------------------------------------------------------- */

  async function refreshSession() {
    if (destroyed) return false;
    const gen = generation;
    const ready = await bootstrapHarnessSession({
      getAccount: () => adapter.getAccount(),
      getAccessToken: () => adapter.getAccessToken(),
    });
    if (destroyed || gen !== generation) return false;
    if (!ready) {
      enterAuthRequired();
      return false;
    }
    approvals.setConnection('online');
    // После временной сетевой ошибки токен мог появиться позже: транспорт
    // (access GET/SSE/approvals) пересоздаётся только теперь, с токеном.
    if (!accessController) startAuthenticatedSession();
    return true;
  }

  async function refreshApprovals() {
    if (destroyed || !adapter.getAccount()) return;
    const gen = generation;
    const token = await adapter.getAccessToken();
    if (!token || destroyed || gen !== generation) return;
    try {
      // Полный узел approvals_v2 владельца: свежий snapshot для контроллера.
      const url = BRIDGE_WEB_CONFIG.databaseURL.replace(/\/+$/, '') +
        '/bridge/approvals_v2/' + encodeURIComponent(ownerUid()) + '.json?auth=' +
        encodeURIComponent(token);
      const response = await adapter.fetch(url, { method: 'GET' });
      if (!response.ok || gen !== generation || destroyed) return;
      const data = await response.json();
      const items = Object.values(data || {})
        .filter((item) => item && item.approvalId);
      approvals.applySnapshot(items);
    } catch (e) {
      // Ошибка свежего чтения: контроллер остаётся заблокированным.
    }
  }

  // Без действующей Bridge-сессии RTDB не трогаем: ни access GET, ни SSE.
  // Форма входа остаётся единственным сетевым действием пользователя.
  function enterAuthRequired() {
    clearSubscriptions();
    clearPresenceTimer();
    approvals.setConnection('auth-expired');
    renderPresence(null);
    if (authRequired) return;   // форма уже открыта: не стираем введённые поля
    authRequired = true;
    renderAuthPanel('');
    if (el.pendingChip) el.pendingChip.hidden = true;
    // Logout/истёкшая сессия: форма и активная память настроек очищаются, до
    // нового входа чужие значения не показываются (F6.2.7). Pending прошлой
    // сессии не смешивается с новой (F6.3.11). Группа доступа и её контроллер
    // гасятся вместе с сессией (teardown на logout, A7.2.7).
    closeSettings();
    settings.reset();
    destroyAccess();
    pendingStore = null;
    renderPendingButton();
  }

  function startAuthenticatedSession() {
    authRequired = false;
    removeAuthPanel();
    // Настройки — по owner/device текущей сессии: смена ПК или владельца
    // начинает новое хранилище, старые записи не подмешиваются (F6.2.5).
    settingsStore = createSettingsStore({
      storage,
      ownerUid: ownerUid(),
      deviceId: currentDeviceId(),
      catalog: MODEL_CATALOG,
    });
    const loaded = settingsStore.load();
    settingsLoadNotice = loaded.ok ? '' :
      'В хранилище повреждённая запись настроек. Проверьте значения и сохраните явно.';
    // Pending-made тоже по owner/device: восстановление после перезагрузки
    // страницы возвращает кнопку повтора, не создавая новый commandId.
    pendingStore = createPendingCommandStore({
      storage,
      ownerUid: ownerUid(),
      deviceId: currentDeviceId(),
    });
    pendingStore.load();
    renderPendingButton();
    approvals.setConnection('online');
    // A7.3: группа «Доступ к ПК» строится на сессию; mount читает policy/
    // status, подписки (ниже) несут live-обновления обоих узлов. Оба шага —
    // только после успешного getAccessToken(): иначе URL уйдёт без ?auth=.
    createAccess();
    subscribeAll();
    renderPresence(lastPresence);
    refreshApprovals();
  }

  async function startSession() {
    if (destroyed) return;
    generation += 1;                 // ответы прошлой сессии выбрасываются
    clearSubscriptions();
    clearPresenceTimer();
    destroyAccess();
    removeAuthPanel();
    authRequired = false;
    const gen = generation;
    const ready = await bootstrapHarnessSession({
      getAccount: () => adapter.getAccount(),
      getAccessToken: () => adapter.getAccessToken(),
    });
    if (destroyed || gen !== generation) return;
    if (!ready) {
      enterAuthRequired();
      return;
    }
    // Параллельный refreshSession мог уже поднять транспорт этого поколения.
    if (!accessController) startAuthenticatedSession();
  }

  /* --- Старт --------------------------------------------------------------------------------------- */

  adapter = createHarnessFirebase({ config: BRIDGE_WEB_CONFIG, storage });
  startSession();
  // Единый владелец геометрии iOS (F6.1): монтируется один раз на маршрут,
  // destroy на unmount; Dialog получает onLayout после обновления геометрии.
  viewport = mountHarnessViewport({
    app: document.getElementById('app'),
    root: view,
    onLayout: scheduleDialogLayout,
  });

  return {
    unmount() {
      if (destroyed) return;
      destroyed = true;
      generation += 1;
      clearSubscriptions();
      if (presenceTimer) {
        clearInterval(presenceTimer);
        presenceTimer = 0;
      }
      if (layoutFrame) {
        cancelAnimationFrame(layoutFrame);
        layoutFrame = 0;
      }
      for (const [target, type, handler, options] of listeners) {
        try {
          target.removeEventListener(type, handler, options);
        } catch (e) { /* снятие слушателя не должно ронять выход */ }
      }
      listeners.length = 0;
      closeDeviceMenu();
      removeAuthPanel();
      if (viewport) {
        viewport.destroy();
        viewport = null;
      }
      approvals.destroy();
      if (settings) {
        settings.destroy();
        settings = null;
      }
      settingsStore = null;
      destroyAccess();
      pendingStore = null;
      statusNodes.clear();
      feed.commands.clear();
      feed.executions.clear();
      feed.results.clear();
      if (el.pendingChip) el.pendingChip.hidden = true;
      if (el.presence) el.presence.textContent = 'Проверяем связь с ПК…';
      announce('');
    },
  };
}
