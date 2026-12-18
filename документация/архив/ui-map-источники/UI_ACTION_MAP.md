# Карта UI YouPlanner — экраны и интерактивные элементы (черновик аудита, 2026-11-19)

> **АРХИВ.** Исторический черновик аудита; не является действующим описанием
> интерфейса. Текущее состояние — [СТАТУС](../../СТАТУС.md).

Источник: чтение кода `index.html` (1168 строк), `js/app.js`, `js/ui/router.js`, `js/events/{nav-events,screens-events,sync-data-events}.js`, `js/ui/*.js`, `js/harness/*.js`, `js/harness/diary-ui/*.js`. Метод: `addEventListener`/`onclick`/делегирование найдены grep'ом и чтением; «статус привязки» — проверка в коде, НЕ запуск в браузере (запуск отдельно помечен «прогон»).

Реестр экранов — `js/ui/router.js:21-50` (SCREENS): main, settings, edit-habits, habits-archive, qaza, prayer, prayer-settings, fast, stats, stats-qaza, stats-habits, stats-habit, stats-fast, stats-sleep, sleep, matrix, schedule, schedule-edit, assistant, harness (fullscreen), diary (fullscreen). Переключение — `switchAppView` (`js/app.js:383-447`), рендеры — `ROUTE_RENDER` (`js/app.js:313-372`). Неизвестное имя экрана → главный + console.warn один раз (`app.js:388-394`).

Общая привязка обработчиков: `bindNavEvents()` (`js/events/nav-events.js:16-333`), `bindScreensEvents()` (`js/events/screens-events.js:32-372`), `bindSyncDataEvents(ctx)` (`js/events/sync-data-events.js:18-231`) — все вызываются из `init()` app.js однократно; Harness/Diary монтируют свои обработчики при входе на маршрут и снимают при выходе.

## 1. Шапка и глобальная навигация (видна только на main, router.js:77-94)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| шапка | `#stats-menu-btn` (гамбургер, только телефон) | `openStatsMenu` | nav-events.js:101 | панель статистики открывается | ОК |
| шапка | `#week-prev` / `#week-next` | `changeWeek(-1/+1)` | sync-data-events.js:154,157 | таблица недели листается | ОК |
| шапка | `#week-today` | `goToday` | sync-data-events.js:160 | возврат к текущей неделе | ОК |
| шапка | `#assistant-btn` | `switchAppView('assistant')` | screens-events.js:55 | экран ассистента | ОК |
| шапка | `#harness-btn` | `switchAppView('harness')` | nav-events.js:42 | экран ПК-агента | ОК |
| шапка | `#diary-btn` | `switchAppView('diary')` | nav-events.js:39 | экран дневника | ОК |
| шапка | `#qaza-btn` | `switchAppView('qaza')` | screens-events.js:36 | экран каза | ОК |
| шапка | `#schedule-btn` | `switchAppView('schedule')` | screens-events.js:205 | экран расписания | ОК |
| шапка | `#settings-btn` | `switchAppView('settings')` | nav-events.js:32 | экран настроек | ОК |
| главный | таб-бар `#tab-bar .tab-item` ×5 (телефон) | `switchAppView(data-view)` | nav-events.js:327-332 | переключение разделов | ОК |
| главный | `#main-view-switch` (День/Неделя, телефон) | `ui.mainView` + `renderMainView` + localStorage `youplanner.mainView` (молчаливый skip при квоте) | sync-data-events.js:183-192 | режим переключается и запоминается | ОК |
| главный | `#day-tab-1` / `#day-tab-2` (половины недели) | `ui.mobileDayPage = 0/1` + `renderTable` | sync-data-events.js:203-216 | листание половин недели | ОК |
| window | `resize` | `renderMainView()` при смене mobile/desktop + `tab-bar.hidden` | sync-data-events.js:222-230 | перерисовка только при реальной смене режима | ОК |
| window | `visualViewport resize/scroll` | `syncSheetToKeyboard` | screens-events.js:223-226 | шторки следуют за клавиатурой | ОК |
| document | `keydown Escape` | слои: матрица → попап удаления реплики → панель статистики → модалка ключа → модалка привычки → шторка уровня (ровно один слой за нажатие) | screens-events.js:290-333 | верхнее окно закрывается | ОК |
| document | `visibilitychange` | hidden: `flushPendingSync()` + `flushPendingSleepSave()`; visible: `syncFromCloud()` | screens-events.js:272-281 | неотправленные правки уходят до закрытия | ОК |
| document | `focusin/focusout` в `.sheet-panel` | `scrollIntoView` + paddingBottom 40px | screens-events.js:229-246 | поле не уходит под клавиатуру | ОК |

## 2. Главная: таблица недели и карточки дня

Делегирование: `#habits-table` и `#day-cards` — `change`/`click` → `onTableChange`/`onTableClick` (nav-events.js:20-21; sync-data-events.js:197-199).

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| main | checkbox `.cell-check` (да/нет) | `onTableChange` → `onCellChange(habit,date,true/undefined)`; при отказе записи — откат вида ячейки | main-table.js:396-433,420-434 | отметка пишется локально, прогресс обновляется; отказ хранилища → откат UI + тост | ОК (ветка архива: `habit.isArchived === true` игнорируется, main-table.js:408) |
| main | кнопка `.cell-x` («не выполнено») | `onTableClick` → value=false; повторный клик сбрасывает в undefined | main-table.js:498-514 | запись false / сброс | ОК |
| main | кнопка `.cell-level-btn` | `openLevelSheet(habitId,date)` | main-table.js:487-495 | шторка «Как выполнено?» открывается | ОК |
| main | select `.cell-select` (choice) | value='' → удаление записи; иначе запись + `syncLevelCell` | main-table.js:437-446 | значение сохраняется, рамка уровня обновляется | ОК |
| main | number `.cell-number` | ''/отрицательное/NaN → удаление; иначе запись | main-table.js:449-463 | 0 — значимое значение | ОК |
| main | шторка `#level-sheet` `.level-option` (full/two-min) | `onLevelPick` | screens-events.js:249-251; level-sheet.js:61 | уровень записан, шторка закрыта | ОК |
| main | шторка `[data-level-sheet-close]` (подложка/Отмена) | `closeLevelSheet` | screens-events.js:254-257 | отмена ничего не пишет | ОК |
| main | строка привычки | без собственного обработчика (не кликабельна — данные редактируются в контролах) | — | — | замысел, не дефект |

## 3. Каза-намазы (`#qaza-view`)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| qaza | `#prayer-btn` (шапка) | `switchAppView('prayer')` | nav-events.js:52 | экран молитв | ОК |
| qaza | `#fast-btn` (шапка) | `switchAppView('fast')` | screens-events.js:169 | экран уразы | ОК |
| qaza | `#qaza-back` | `switchAppView('main')` | screens-events.js:40 | возврат на главную | ОК |
| qaza | `#qaza-start` (radio «Откуда продолжаем») | change → `onQazaStartChange` | screens-events.js:157 | курсор очереди переносится | ОК |
| qaza | `#qaza-plan` → кнопка `#qaza-done` «Выполнено» | click → `onQazaDone` (делегирован, защита от двойного тапа `qazaDoneProcessing` + `disabled` + `QAZA_DONE_LOCK_MS`) | screens-events.js:154; qaza-view.js:219-243 | отметка дня каза; ночью — тост «Каза зачтена во вчерашний день» | ОК |
| qaza | `#qaza-add` (radio «Какой намаз добавить») | change → `onQazaAddPick` | screens-events.js:160 | кнопка «Добавить» разблокируется | ОК |
| qaza | `#qaza-add-btn` | click → `onQazaAddSubmit` | screens-events.js:163 | остаток +1, запись в историю «добавлено вручную» | ОК |
| qaza | `#qaza-undo` | click → `onQazaUndo` | screens-events.js:151; qaza-view.js:247-251 | отмена последнего, снятие там же, где легло | ОК |

## 4. Молитвы (`#prayer-view`) и настройки молитв (`#prayer-settings-view`)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| prayer | `#prayer-back` | `switchAppView('qaza')` | nav-events.js:57 | возврат в каза | ОК |
| prayer | `#prayer-geo` | `onPrayerGeo` | nav-events.js:62 | запрос геолокации | ОК (реальная геолокация в аудите не дергалась) |
| prayer | `#prayer-lat` / `#prayer-lng` | без своего обработчика; читаются `onPrayerManualSave` | nav-events.js:65; prayer-view.js | поля-ввод, сохранение кнопкой | ОК |
| prayer | `#prayer-save` | `onPrayerManualSave` | nav-events.js:65 | координаты сохранены, времена посчитаны | ОК |
| prayer | `#prayer-show-all` | `onPrayerShowAll` | nav-events.js:68 | раскрывает полный список времён (разово) | ОК |
| prayer-settings | `#prayer-settings-back` | `switchAppView('settings')` | nav-events.js:77 | возврат в настройки | ОК |
| prayer-settings | `#prayer-method` (radio) | change → `onPrayerMethodChange` | nav-events.js:85 | метод расчёта меняется | ОК |
| prayer-settings | `#prayer-madhhab` (radio) | change → `onPrayerMadhhabChange` | nav-events.js:82 | Аср пересчитывается | ОК |
| prayer-settings | `#prayer-refresh` | `onPrayerRefresh` | nav-events.js:88 | координаты обновлены | ОК |

## 5. Ураза (`#fast-view`)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| fast | `#fast-back` | `switchAppView('qaza')` | screens-events.js:174 | возврат в каза | ОК |
| fast | `#fast-init-save` | `onFastInitSave` | screens-events.js:179 | счётчик создан/изменён | ОК |
| fast | `#fast-init-value` keydown Enter | `onFastInitSave` | screens-events.js:197-199 | Enter = Сохранить | ОК |
| fast | `#fast-init-cancel` | `onFastInitCancel` | screens-events.js:182 | форма закрывается без записи | ОК |
| fast | `#fast-done` | `onFastDone` | screens-events.js:185 | остаток −1 | ОК |
| fast | `#fast-add` | `onFastAdd` | screens-events.js:188 | форма добавления дней | ОК |
| fast | `#fast-edit` | `onFastEdit` | screens-events.js:191 | форма изменения счётчика | ОК |

## 6. Расписание (`#schedule-view`) и редактор (`#schedule-edit-view`)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| schedule | `#schedule-back` | `switchAppView('main')` | screens-events.js:45 | возврат на главную | ОК |
| schedule | `#schedule-switch` (Будний/Выходной/Ураза/Физработа) | click → `ui.scheduleType` + `renderScheduleView` | screens-events.js:211-220 | тип дня переключается | ОК |
| settings→edit | `#settings-edit-schedule` | `switchAppView('schedule-edit')` + `renderScheduleEditView` | screens-events.js:337-341 | редактор расписания | ОК |
| schedule-edit | `#schedule-edit-back` | `switchAppView('settings')` | screens-events.js:345-349 | возврат в настройки | ОК |
| schedule-edit | `#schedule-edit-switch` | `ui.scheduleEditType` + `renderScheduleEditView` | screens-events.js:354-365 | тип дня редактора переключается | ОК |
| schedule-edit | `#schedule-add-form` submit (time+text+Добавить) | `onScheduleAddSubmit` | screens-events.js:368 | пункт расписания добавлен | ОК |
| schedule-edit | `#schedule-edit-list` click | `onScheduleEditListClick` (удаление пунктов) | screens-events.js:371; schedule-view.js | пункт удалён | ОК |

## 7. ИИ-Ассистент (`#assistant-view`, модалка `#assistant-key-modal`)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| assistant | `#assistant-back` | `switchAppView('main')` | screens-events.js:58 | возврат на главную | ОК |
| assistant | `#assistant-settings` (шестерёнка) | `openAssistantKeyModal()` | screens-events.js:61-65 | модалка настроек, стартовая вкладка зависит от наличия ключа | ОК |
| assistant | `#assistant-clear` (корзина) | `onAssistantClear` | screens-events.js:68 | очистка истории | ОК |
| assistant | `#assistant-form` submit (кнопка `#assistant-send` type=submit) | `onAssistantFormSubmit` | screens-events.js:71 | отправка сообщения | ОК |
| assistant | `#assistant-input` keydown | `onAssistantInputKeydown` (Enter отправляет; Shift+Enter по тумблеру; IME не отправляет) | screens-events.js:77-81; assistant-view.js | отправка/перенос строки | ОК |
| assistant | `#assistant-input` input | `onAssistantInputInput` (авто-высота) | screens-events.js:80 | textarea растёт до ~5 строк | ОК |
| assistant | `#assistant-chips` → `.assistant-chip` ×3 (data-chip) + `data-action="analysis"` | click → `onAssistantChipClick` (делегирование) | screens-events.js:83-84; assistant-view.js | реплика-заготовка; «Анализ привычек» собирает снимок 30 дней | ОК |
| assistant | лента `#assistant-chat` — долгое нажатие на пузырь `.assistant-msg` | `bindAssistantChatLongPress` (touch/mouse, passive) | screens-events.js:93-94; assistant-view.js:405-412 | компактный попап «Удалить» у пузыря; `contextmenu` подавляется только в пузырях | ОК |
| assistant | `#assistant-pdf-btn` / `#assistant-image-btn` (label role=button) | клик активирует скрытый `#assistant-pdf-input`/`#assistant-image-input` через label-for | index.html:379-405 | выбор файла | ⚠️ частично: клавиатура не активирует (Enter/Space на label без keydown-обработчика) — см. §12 |
| assistant | `#assistant-pdf-input` change | `onAssistantPdfPick` | screens-events.js:132-134 | PDF вложен, плашка показана | ОК |
| assistant | `#assistant-image-input` change | `onAssistantImagePick` (multiple) | screens-events.js:141-144 | фото вложены | ОК |
| assistant | `#assistant-pdf-indicator` / `#assistant-image-indicator` | click → `onAssistantPdfClear` / `onAssistantImageClear` | screens-events.js:136-148 | вложение убрано | ОК |
| модалка | `#assistant-settings-switch` табы (persona/api) | `onAssistantSettingsTabClick` | screens-events.js:111-113 | панели переключаются, aria-selected | ОК |
| модалка | `#assistant-context-days` / `#assistant-temperature` / `#assistant-max-tokens` (range) | input → `onAssistantPersonaRangeInput` (живая подпись) | screens-events.js:117-121 | подпись обновляется; сохранение кнопкой | ОК |
| модалка | `#assistant-shift-enter` (switch) | без change-обработчика — читается live в `onAssistantInputKeydown` | screens-events.js (нет); assistant-view.js | тумблер действует немедленно | ОК (замысел «без обработчика») |
| модалка | `#assistant-model-select` | change → `onAssistantModelChange` (сохраняется сразу) | screens-events.js:126-128 | модель выбрана | ОК |
| модалка | `#assistant-key-save` / `#assistant-key-cancel` / `#assistant-key-close` | `onAssistantKeySave` / `onAssistantKeyCancel` / `closeAssistantKeyModal` | screens-events.js:97-103 | ключ сохранён / модалка закрыта | ОК |
| модалка | подложка `[data-assistant-key-close]` | `closeAssistantKeyModal` | screens-events.js:105-106 | закрытие по клику вне окна | ОК |
| модалка | `#assistant-key-input` (password) | без keydown — Enter не сохраняет | screens-events.js (нет) | — | ⚠️ Enter не отправляет (см. §12) |

## 8. Настройки (`#settings-view`)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| settings | `#settings-back` | `switchAppView('main')` | nav-events.js:46 | возврат на главную | ОК |
| settings | `#settings-edit-habits` | `switchAppView('edit-habits')` | nav-events.js:291 | редактор привычек | ОК |
| settings | `#settings-habits-archive` | `switchAppView('habits-archive')` | nav-events.js:312 | архив привычек | ОК |
| settings | `#settings-stats` | `switchAppView('stats')` | nav-events.js:93 | хаб статистики | ОК |
| settings | `#settings-prayer` | `switchAppView('prayer-settings')` | nav-events.js:72 | настройки молитв | ОК |
| settings | `#settings-sleep` | `switchAppView('sleep')` (запоминает точку возврата, app.js:429) | nav-events.js:156 | цикл сна | ОК |
| settings | `#settings-bg-file` change | `onBgFilePick` | sync-data-events.js:127 | фото фона сжимается в IndexedDB | ОК |
| settings | `#settings-bg-dim` input/change | `onBgDimInput` (живая) / `onBgDimChange` (сохранение) | sync-data-events.js:129-132 | затемнение фона | ОК |
| settings | `#settings-bg-reset` | `onBgReset` | sync-data-events.js:133-134 | фон сброшен | ОК |
| settings | `#settings-export` | `exportData` | sync-data-events.js:121-122 | JSON-копия скачана | ОК |
| settings | `#settings-import` | открывает `#settings-import-file` | sync-data-events.js:137-141 | диалог выбора файла | ОК |
| settings | `#settings-import-file` change | `importData(file)` + сброс value | sync-data-events.js:143-150 | импорт после валидации | ОК |
| settings | `#settings-owner-signin` | `ownerSignIn(email,password)`; пароль стирается из поля и памяти | sync-data-events.js:82-108 | вход владельца; ошибки — со стены Firebase | ОК |
| settings | `#settings-owner-signout` | `ownerSignOut` | sync-data-events.js:112-117 | выход, работа локально | ОК |
| settings | `#settings-sync-now` | `syncFromCloud()` → `settleHabitsAfterSync` → `renderMainView`; кнопка disabled на время обмена; различает 401/403 (`deniedStatus`) и «нет связи» | sync-data-events.js:28-53 | обновлено с сервера / честная причина отказа | ОК |
| settings | `#settings-sync-push` | `syncToCloud()`; без ответа — error-тост, не «Отправлено» | sync-data-events.js:57-77 | отправка / честный сбой | ОК |
| settings | `#settings-owner-email` / `#settings-owner-password` | без keydown; не в `<form>` — Enter не входит | sync-data-events.js (нет) | — | ⚠️ Enter не отправляет (см. §12) |

## 9. Редактор привычек (`#habits-edit-view`, модалка `#habit-modal`)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| edit-habits | `#habits-edit-back` | `switchAppView('settings')` | nav-events.js:296 | возврат в настройки | ОК |
| edit-habits | `#habits-edit-add` | `openModal` | nav-events.js:301 | модалка новой привычки | ОК |
| edit-habits | `#habits-edit-list` click | `onHabitsEditClick`: `.habit-delete` (удаление), `.habit-archive` (диалог «В архив»), `.habit-save`, `.habit-row-head` (раскрытие) | nav-events.js:305; habits-edit.js:259-330 | действия строки редактора | ОК |
| edit-habits | `#habits-edit-list` change | `onHabitsEditChange`: `.edit-delete`/`.edit-archive`/`.edit-save`, поля строки | nav-events.js:306; habits-edit.js:330-373 | правки полей строки | ОК |
| модалка | `#habit-list` click | `onHabitListClick` | nav-events.js:25-27 | выбор строки | ОК |
| модалка | `#habit-form` submit | `onFormSubmit` | sync-data-events.js:163 | новая привычка добавлена | ОК |
| модалка | `#form-type` change | `updateFormFields` | sync-data-events.js:166 | поля под тип (unit/goel) | ОК |
| модалка | `#form-cancel` («Сбросить») | reset + updateFormFields + очистка ошибки | sync-data-events.js:169-175 | форма очищена | ОК |
| модалка | `[data-modal-close]` (подложка + `#modal-close`) | `closeModal` | screens-events.js:260-265 | модалка закрыта | ОК |
| edit-habits | `.habit-archive` → подтверждение → `setHabitArchived` | в habits-edit.js:274-285 (диалог называет привычку, история сохраняется) | habits-edit.js:274 | архивация из редактора | ОК (прогон: e2e habits-archive 5/5) |

## 10. Архив привычек (`#habits-archive-view`)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| habits-archive | `#habits-archive-back` | `switchAppView('settings')` | nav-events.js:317 | возврат в настройки | ОК |
| habits-archive | `#habits-archive-list` click → `.archive-restore` | `onHabitsArchiveClick` (делегирован; защита от повторных нажатий — см. habits-archive-view.js) | nav-events.js:323; habits-archive-view.js:67-69 | привычка возвращена с прежним id и отметками | ОК (прогон: e2e habits-archive 5/5) |
| habits-archive | `#habits-archive-empty` / `#habits-archive-error` | без обработчиков — информационные | index.html:897-898 | пустое состояние / ошибка сохранения | замысел |

## 11. Статистика (хаб + категории + панель «Меню»)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| stats | `#stats-back` | `switchAppView(statsReturnView)` (запоминается на входе, app.js:425) | nav-events.js:199 | возврат туда, откуда вошли | ОК |
| stats | `#stats-row-qaza` / `-sleep` / `-fast` / `-habits` | `switchAppView('stats-*')` | nav-events.js:206-219 | категория статистики | ОК |
| stats | `#stats-row-matrix` (data-matrix-view) | `switchAppView('matrix')` | nav-events.js:237 | матрица | ОК |
| stats | `#diary-overview-open` | `link.onclick = () => switchAppView('diary')` с `diaryInitialScreen='statistics'` (программная привязка на входе в stats) | app.js:321-323 | статистика дневника в экране дневника | ОК |
| панель | `#stats-menu-backdrop` | `closeStatsMenu` | nav-events.js:103-104 | панель закрыта | ОК |
| панель | `#stats-menu` → `.stats-menu-item` | делегирование: `data-stats-view` → экран; `data-sleep-view` → sleep; `data-matrix-view` → matrix; `data-diary-view` → diary; `data-harness-view` → harness | nav-events.js:107-135 | переходы из «Меню» | ОК |
| панель | `#stats-hub-toggle` (аккордеон категорий) | toggle `#stats-hub-sub.hidden` + `aria-expanded` | nav-events.js:142-151 | категории раскрылись | ОК |
| категории | `#stats-qaza-back` / `-fast-back` / `-sleep-back` / `-habits-back` / `-habit-back` | `switchAppView('stats')` / `'stats-habits'` | nav-events.js:201,221,226,250,255 | возврат в хаб | ОК |
| stats-habits | `#stats-habits-list` → `[data-habit-id]` | click → `setStatsHabitId(id)` + `switchAppView('stats-habit')` | nav-events.js:263-271 | карточка привычки | ОК |
| все категории | период-боксы (`#stats-period`, `#stats-qaza-period`, `#stats-habits-period`, `#stats-habit-period`, `#stats-fast-period`, `#stats-sleep-period`) | click → `saveStatsPeriod(category, period)` + `renderStatsCategory(category)` (id→категория из STATS_PERIOD_BOXES) | nav-events.js:277-287 | период per-категории, сохраняется на устройстве | ОК |

## 12. Цикл сна (`#sleep-view`)

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| sleep | `#sleep-back` | `flushPendingSleepSave()` + `switchAppView(sleepReturnView)` | nav-events.js:167-170 | отложенная запись не теряется | ОК |
| sleep | `#sleep-bed` / `#sleep-fall` / `#sleep-wake` | input+change → `onSleepFieldChange` | nav-events.js:172-177 | пересчёт циклов на каждый ввод | ОК |
| sleep | `#sleep-follow-rec` (checkbox) | change → `onSleepFieldChange` | nav-events.js:181-182 | время для истории меняется | ОК |
| sleep | `#sleep-on-plan` (checkbox) | change → `onSleepFieldChange`; снятая галочка открывает `#sleep-real-wake-field` | nav-events.js:186-187 | поле факта появляется | ОК |
| sleep | `#sleep-real-wake` | input+change → `onSleepFieldChange` | nav-events.js:190-194 | факт подъёма записан | ОК |
| sleep | `#sleep-excluded` (checkbox) | change → `onSleepFieldChange` | nav-events.js:188-189 | день исключён из статистики | ОК |

## 13. Матрица Эйзенхауэра (`#matrix-view`, рендерится динамически)

Экран целиком перерисовывается в `#matrix-screen`; листы appending-уются в `#matrix-view` и переживают перерисовку (index.html:817-824). Обработчики внутри рендера (динамические, навешиваются на создаваемые узлы — при перерисовке старые узлы с обработчиками выбрасываются целиком, поэтому накопления нет):

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| matrix | `#matrix-back` (внутри экрана) | делегированный click на `#matrix-view` → `switchAppView('main')` | nav-events.js:243-248 | возврат на главную | ОК |
| matrix | квадрат «+» (`.matrix-card-add` ×4) | `openTaskComposer({quadrantId})` | matrix-view.js:513,639 | лист создания задачи | ОК (прогон: matrix-layout 24/24) |
| matrix | заголовок квадранта | `openQuadrantView(quadrant.id)` | matrix-view.js:507 | полноэкранный квадрант | ОК |
| matrix | чекбокс задачи | `toggleDone(task.id)` | matrix-view.js:376 | отметка выполнено | ОК |
| matrix | действия задачи: расписание / перенос / архив / восстановление / удаление | `openDateSheet` (437), `openMoveSheet` (445), `openArchiveView` (481), `restoreFromArchive` (418), `confirmPurge` (421) | matrix-view.js:418-481 | листы и подтверждения | ОК |
| matrix | pills задачи: дата / приоритет / меню | `openDateSheet` (1007), `openPriorityMenu` (1015), `openQuadrantMenu` (995) | matrix-view.js:995-1015 | карточки управления | ОК |
| matrix | лист создания: submit / keydown / title+notes input | submit (960), keydown (964), inputs (940,954) | matrix-view.js:940-996 | задача создаётся, черновик держится | ОК |
| matrix | календарный лист: close/ready/clear/quick-чипы/prev/next/день/«весь день» | matrix-view.js:1545-1740 | matrix-view.js | дата выбрана | ОК |
| matrix | напоминания и повторения: строки → листы, interval/unit change, режимы | matrix-view.js:1790-2336 | matrix-view.js | напоминание/повторение настроены | ОК |
| matrix | подложки листов | `close` по backdrop: matrix-view.js:828,905,1218,1500,1993 | matrix-view.js | листы закрываются | ОК |
| matrix | `handleMatrixEscape` | document keydown Escape — гасит ровно один слой листов | screens-events.js:297; matrix-view.js (handleMatrixEscape) | верхний лист закрыт | ОК |
| matrix | Tab-ловушка фокуса | `trapTab(panel)` keydown Tab | matrix-view.js:339-345 | фокус не уходит в фон | ОК |
| matrix | переход с незакрытым листом | `handleMatrixNavigation(name)` в switchAppView: вопрос «Продолжить редактирование/Отбросить» | app.js:400 | черновик не теряется | ОК |
| matrix | уведомления | `js/ui/matrix-notices.js` (отрисовка notice-плашек, без самостоятельных обработчиков) | matrix-notices.js | — | замысел |

## 14. Дневник (`#diary-view`, динамический UI `js/harness/diary-ui/`)

Монтируется `mountDiary({onBack, initialScreen, onSubmitDiaryAnalysis})` на входе в маршрут (`app.js:343-364`), гасится на выходе (`app.js:431-434`). Экраны: home / history / event / settings / statistics / triggers / analysis / export / import (`diary-ui/index.js:101-102`). Кнопки создаются фабрикой `button()` с навешенным click (`diary-ui/dom.js:5`).

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| diary (все) | «← Назад» | `back()`: стек экранов или `onBack` (выход на main); гвард `canLeave()` | diary-ui/index.js:33-37 | назад по стеку; при `ctx.dirty` — вопрос | ОК |
| diary (все) | «Настройки» | `ctx.open('settings')` | diary-ui/index.js:38 | экран настроек дневника | ОК |
| diary | «Повторить синхронизацию» | `synchronize()` | diary-ui/index.js:39,55-61 | статус синхронизации честный (blocked/unknown/pending/ok) | ОК |
| diary/home | «Рецидив» | `showRelapse(ctx)` | diary-ui/index.js:70 | диалог рецидива (dialogs.js submit с busy) | ОК |
| diary/home | «Вся история» | `ctx.open('history')` | diary-ui/index.js:73 | список истории | ОК |
| diary/home | `<image href="...tree-reference.png">` в SVG | статичное дерево, не обработчик | diary-ui/index.js:65 | декорация | замысел (файл `js/harness/diary-ui/tree-reference.png` существует, 73780 байт — проверено `ls`, 2026-11-19) |
| diary/history | строки событий → карточка записи | `eventRow(ctx,e)` + `ctx.open('event', id)` | diary-ui/index.js:72; history.js | редактирование записи | ОК |
| diary/event | форма записи (dialogs/history) | submit с busy-гвардом (`dialogs.js:18,48`; `history.js:83`) | history.js:83 | запись сохраняется, busy не даёт двойного сабмита | ОК |
| diary/settings | поля настроек | input → `ctx.dirty=true` (`settings.js:34`), категории/триггеры (`categories.js:10,19`) | diary-ui/settings.js; categories.js | черновик помечается | ОК |
| diary/export/import | file input | change → план/согласие (`diary-ui/settings.js:85`) | diary-ui/settings.js:85 | импорт/экспорт JSON с согласием | ОК |
| diary/analysis | «Общий анализ в чате» → окно согласия → «Передать и проанализировать» | `renderAnalysis(ctx)` → `ctx.onSubmitDiaryAnalysis(payload)` → `switchAppView('assistant')` + `submitDiaryAnalysis` | app.js:353-357; diary-ui/analysis.js; assistant-view.js (`submitDiaryAnalysis`) | сеть молчит до согласия; один запрос после подтверждения | ОК (прогон: e2e diary-chat 4/4) |
| diary | document `visibilitychange` + window `online` | tick/synchronize при возврате | diary-ui/index.js:119 | пересинхронизация после возврата | ОК |
| diary | dirty-гвард | `canLeave()` использует `window.confirm('Отбросить несохранённые изменения?')` | diary-ui/index.js:33 | нативный confirm | ⚠️ стиль: нативный confirm вместо inline-блока, принятого в Harness-настройках (F6.2.8) — не дефект, расходится с паттерном проекта |

## 15. Harness / ПК-агент (`#harness-view` + `#harness-approval`)

Монтируется `mountHarness({onBack})` на входе (`app.js:367-371`), unmount на выходе снимает все tracked-слушатели, таймеры, viewport, approvals, settings (`index.js:1147-1197`). Привязки через `bind(target,type,handler)` (`index.js:889-893`).

| Экран | Элемент | Обработчик | Файл:строка | Ожидаемый результат | Статус привязки |
|---|---|---|---|---|---|
| harness | «Назад» (aria-label, без id) | `onBack` → `switchAppView('main')` | index.js:127,916-918 | выход с маршрута, unmount сессии | ОК |
| harness | `#harness-open-settings` | открытие settings-view без unmount | index.js:386-388 | настройки модели | ОК |
| harness | `#harness-settings-back` | возврат в чат (dirty-guard: inline-блок «Есть несохранённые изменения») | index.js:389-391; settings-view.js | возврат с выбором | ОК |
| harness | «Меню ПК» (aria-label) | `openDeviceMenu()/closeDeviceMenu()` | index.js:128,919-923,782-840 | список ПК + presence + «Проверка контура» | ОК |
| harness | пункт меню устройства | click → `storedDevice` + `startSession()` (свежие подписки) | index.js:815-823 | смена ПК | ОК |
| harness | «Проверка контура…» (verification) | `sendVerification()` | index.js:830-833 | тестовая команда контура | ОК |
| harness | auth-панель «Войти» | `adapter.signIn(email,password)` | index.js:754-775 | вход владельца Harness (Bridge-проект) | ОК (в аудите НЕ выполнялся — нужен реальный Bridge-Firebase) |
| harness | `#harness-form` submit | `chat.trySend()` | index.js:895-898 | команда создаётся с commandId | ОК |
| harness | `#harness-input` keydown (в chat.js) | Ctrl/Cmd+Enter — отправка; plain Enter — перенос; IME не отправляет | chat.js:161-176 | соответствует U5.7 | ОК |
| harness | `#harness-input` input | autosize + saveDraft + layout dialog | index.js:899-904 | черновик сохраняется | ОК |
| harness | `#harness-new-messages` | скролл вниз, скрытие плашки | index.js:905-908 | новые сообщения | ОК |
| harness | `#harness-pending` | `approvals.open()` + layout | index.js:909-912 | очередь подтверждений | ОК |
| harness | `#harness-retry-send` | `retryPendingSend()` (тот же commandId/digest) | index.js:913-915,687-711 | повтор без нового ID | ОК |
| harness | dialog approve/reject | `approvals.decide('approved'/'rejected')` | index.js:926-927 | решение CAS; Escape/backdrop НЕ пишут решение | ОК |
| harness | dialog cancel / backdrop click / close | `approvals.collapse()` только представление | index.js:931-947 | свернуть без записи | ОК |
| harness | settings form: submit / input (markDirty) / provider+model change / discard | settings-view.js:46-48,343-357 | settings-view.js | сохранение локальных настроек, revision | ОК |
| harness | window resize/orientationchange, document visibilitychange, online/offline, storage | layout/sync/auth-обработчики, снимаются на unmount | index.js:956-976,395 | пересчёт геометрии, статус связи | ОК |
| harness | viewport | `mountHarnessViewport({app,root,onLayout})`, destroy на unmount | index.js:1151-1159,1177-1181; viewport.js | один владелец геометрии iOS | ОК |

## 16. Фон приложения (слои `#app-bg-layer`, `#app-bg-scrim`)

Неинтерактивные (`aria-hidden`), управление — только через Настройки (§8: bg-file/bg-dim/bg-reset, app.js:457+). Статус: замысел.

## 17. Элементы без подключённого обработчика (полный список с классификацией)

Проверено: все интерактивные элементы index.html с id — у каждого есть обработчик ИЛИ он активируется нативным поведением (label-for, form submit, details/summary). Найденные случаи, где активация частично зависит от нативного поведения и НЕ покрывает клавиатуру:

1. **`#assistant-pdf-btn`, `#assistant-image-btn`** (index.html:379-405) — `label role="button" tabindex="0"` вокруг скрытого file input. Клик мышью работает через label-for, но Enter/Space не активируют (keydown-обработчика нет; из JS к кнопкам обращаются только для toggle класса `is-disabled`, assistant-view.js:1463-1467) — клавиатурный пользователь не может прикрепить PDF/фото. Классификация: пробел доступности (a11y), низкая.
2. **`#settings-bg-upload`** (index.html:571-575) — тот же паттерн label role=button tabindex=0 без keydown — «Загрузить фото» недостижимо с клавиатуры. Низкая.
3. **`#assistant-key-input`** (index.html:501-502) — password-поле вне `<form>`, без keydown: Enter не сохраняет ключ, только кнопка. UX-мелочь, низкая.
4. **`#settings-owner-email` / `#settings-owner-password`** (index.html:609-614) — вне `<form>`, без keydown: Enter не выполняет вход. UX-мелочь, низкая.
5. **`#assistant-shift-enter`** — switch без change-обработчика; замысел: читается live в `onAssistantInputKeydown` (assistant-view.js). НЕ дефект.
6. Информационные узлы без обработчиков: `#week-label`, `#qaza-summary`, `#qaza-plan-start`, `#qaza-note`, `#prayer-ring`, `#prayer-list`, `#fast-remaining`, `#sleep-result`, `#habits-note`, `#habits-empty-note`, `#settings-version`, `#settings-sync-status`, `#settings-bg-status`, `#stats-habit-title`, `#diary-overview-text`, `#tab-calendar-date` (SVG-текст даты), `#harness-presence`, `#harness-feedback`, `#harness-announcer`, `#harness-capabilities`, `#harness-*-help`, `#harness-settings-status`, `#harness-settings-error`, `#toast`, `#app-bg-*` — статусные/текстовые, замысел.
7. `#stats-menu-toggle-icon`, `.glass-indicator` — декорации, aria-hidden/не кликабельны. Замысел.

## 18. Подозрения на двойное подключение (проверка в коде)

Проверено чтением всех точек bindEvents. Двойных подключений к одному и тому же элементу НЕ найдено. Отдельные случаи, которые выглядят как кандидаты, но оказались разными контейнерами или разовыми вызовами:

1. `onTableChange`/`onTableClick` навешаны на ДВА контейнера — `#habits-table` (nav-events.js:20-21) и `#day-cards` (sync-data-events.js:197-199): это два разных DOM-контейнера, не дубль.
2. `closeModal` навешан на `[data-modal-close]` (подложка + крестик) И на `#modal-close` (screens-events.js:260-265): `#modal-close` имеет `data-modal-close` в разметке (index.html:1117), поэтому `querySelectorAll('[data-modal-close]')` уже включает его → на крестик вешаются ДВА слушателя одного обработчика `closeModal`. `closeModal` идемпотентен (скрывает модалку), фактических последствий нет, но это реальный дубль подключения: один клик по ✕ вызывает closeModal дважды. Классификация: техническое дублирование без видимого эффекта, низкая.
3. `matrix-view` click-делегирование для `#matrix-back` (nav-events.js:243-248) — один слушатель на статичной секции; внутренние обработчики матрицы навешиваются на пересоздаваемые узлы при каждом рендере — накопления нет (узлы выбрасываются). Прогон matrix-layout 24/24 подтверждает «тап по + не всплывает и открывает один лист».
4. `bindAssistantChatLongPress` — один вызов на `#assistant-chat` (screens-events.js:93-94); лента перерисовывается целиком, слушатели сидят на контейнере — не размножаются.
5. `visibilitychange`: document слушают три независимых обработчика (screens-events.js:272 — sync/sleep flush; diary-ui/index.js:119 — diary tick/sync, снимается на unmount; harness index.js:962 — harness refresh, снимается на unmount через tracked-список). Разные задачи, не дубль.
6. `window.resize`: sync-data-events.js:222 (init, постоянный) и harness index.js:956 (на маршруте, снимается на unmount). Не дубль.
7. `renderSettingsView` вызывает `link.onclick = …` для `#diary-overview-open` при КАЖДОМ входе в stats (app.js:321-322) — присваивание (не addEventListener), перезапись, а не накопление. Не дубль.
8. Период-боксы: один слушатель на контейнер (nav-events.js:277-287), повторный вход в экран не дублирует (bindNavEvents вызывается однократно из init).

## 19. Условные элементы (появляются/исчезают)

- `#habits-note` / `#habits-empty-note` — «не загрузили» vs «все в архиве» (index.html:134,138; renderMainView).
- `#mobile-day-tabs`, `#main-view-switch`, `#tab-bar` — только телефон (router.js:90-93).
- `#sleep-real-wake-field` — показывается снятой галочкой «Встал по плану» (index.html:862; nav-events.js:186).
- `#settings-bg-reset`, `#settings-bg-preview`, `#settings-bg-dim` — видимость зависит от наличия фото (app.js renderBackgroundSettings).
- `#settings-owner-signout` — виден только после входа (index.html:617).
- `#fast-init` vs `#fast-main` — первый запуск/существующий счётчик (fast-view.js).
- `#prayer-welcome` vs `#prayer-times` — нет координат/есть (prayer-view.js).
- `#assistant-pdf-indicator` / `#assistant-image-indicator` — при вложениях (assistant-view.js).
- Harness: `#harness-new-messages`, `#harness-pending`, `#harness-retry-send`, `#harness-feedback` — по состоянию (index.js:167 и др.); auth-панель — без сессии (index.js:740+); меню устройств — по клику; `#harness-settings-view` ↔ `#harness-chat-panel`.
- Diary: экраны home/history/event/settings/statistics/triggers/analysis/export/import (diary-ui/index.js:101-102); диалоги инициализации/рецидива (dialogs.js).
- `#harness-approval` — showModal только из approvals.js (index.html:1083-1088).

## 20. Ограничения карты

- Привязки проверены чтением кода (grep + чтение), кроме помеченных «прогон»: habits-archive действия (e2e 5/5), diary-chat согласие (e2e 4/4), матрица-геометрия (matrix-layout 24/24), assistant-фичи (e2e 6/6), user-crash маршруты вкладок (e2e 9/9), каза-новое-устройство (e2e 2/2).
- Интерактивные экраны Harness (диалог approval, меню ПК, settings) интерактивно в этом аудите НЕ прогонялись — их запуск требует реального Bridge-Firebase/Auth (см. раздел «Заблокированные проверки» в отчёте). Привязки подтверждены чтением index.js/settings-view.js/chat.js/approvals.js.
- Динамические обработчики матрицы перечислены по точкам bind в matrix-view.js; поштучный прогон каждого листа (даты/напоминания/повторения) в браузере не выполнялся — только набор matrix-layout (геометрия и «+»).

---

# Дополнение к карте UI — контейнер `cont/` (2026-11-20)

Копия источника: `audit-2026-11-19/yp/UI_ACTION_MAP.md` (byte-identical). Дополнение — результаты субагента 1 после восстановления (временный каталог `cont/yp2/`).

## Апдейт A — верификация topup-сценариев T1/T5/T6 (2026-11-19, verify-topup)

Артефакты: `cont/yp2/verify-topup.mjs`, `cont/yp2/verify-topup-report.json`, `cont/yp2/actions-yp2.jsonl`.

| Сценарий | Действий | Несовпадений | Статус |
|---|---:|---:|---|
| V-T1-prayer | 16 | 6 | требует сверки с T1 topup |
| V-T5-schedule | 13 | 0 | ок |
| V-T6-stats-mobile | 10 | 3 | десктоп-клик не воспроизвёл |
| V-T6-desktop | 1 | 0 | ок |

Вывод субагента: дефекты T1/T5 не подтвердились по-отдельности в повторном прогоне, T6 — мобильный путь. До 20:07 субагент не успел завершить полный отчёт из-за исчерпания лимита.

## Апдейт B — независимая проверка координатора (2026-11-20)

Найдения YP-F2/F3/F5/F7/F8/F9 подтверждены кодом (см. `cont/FINDINGS.md`). Дополнения к карте:
- YP-F8: `#level-sheet .sheet-panel` (`styles/sheets.css:64-75`) переопределяет `position/left/width`, но наследует `top:50%` + `transform` из `.sheet-panel` — панель уезжает за левый край на ≥768px.
- YP-F9: `js/ui/main-table.js:253/259` (`renderMainView`) ставит `weekNav.hidden = false` без гварда экрана.
- YP-F7: `js/sync/sync.js:670-735` (`syncBody`) не содержит `diaryV1`; корневой PUT `sync.js:571-575` заменяет узел целиком.

