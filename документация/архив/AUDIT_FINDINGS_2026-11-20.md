> **АРХИВ. Исторический отчёт аудита (срез 2026-11-20).** Документ не
> обновляется и не является актуальным состоянием проекта. Текущее состояние —
> [СТАТУС](../СТАТУС.md).

# FINDINGS — подтверждённые дефекты и расхождения

Дата свода: 2026-11-20. Проекты: YouPlanner `C:\Users\Admin\Desktop\youplanner-new` (HEAD `2044a77`), Telegram Bridge `C:\Users\Admin\Desktop\telegram-bridge` (HEAD `8e41fb8`).

Статусы: **подтверждено** — воспроизведено или доказано кодом и логом; **гипотеза** — требует проверки; **среда** — не дефект продукта. Severity: Critical / High / Medium / Low / Info.

## Сводка

| ID | Проект | Severity | Тип | Статус | Кратко |
|---|---|---|---|---|---|
| YP-F7 | YouPlanner | **High** | Потеря данных / гонка | Подтверждено кодом + журналом мока | Корневой PUT синхронизации не содержит `diaryV1` и стирает дневник |
| YP-F2 | YouPlanner | Medium | Доступность (клавиатура) | Подтверждено кодом | `label role=button` без `keydown`: PDF/фото не прикрепить с клавиатуры |
| YP-F3 | YouPlanner | Medium | Доступность/UX | Подтверждено кодом | Поля API-ключа и владельца вне формы: Enter не отправляет |
| YP-F8 | YouPlanner | Low | Вёрстка | Подтверждено кодом + замером предшественника | Попап «Как выполнено?» на ≥768px уезжает за левый край |
| YP-F9 | YouPlanner | Low | Навигация/состояние | Подтверждено кодом + воспроизведением | После сохранения привычки показывается недельная навигация вне главной |
| YP-F5 | YouPlanner | Low | UX-консистентность | Подтверждено кодом | Дневник использует нативный `confirm` вместо inline-гварда |
| YP-F1 | YouPlanner | Info | Дублирующий обработчик | Подтверждено кодом | Двойной `closeModal`, идемпотентен |
| YP-DOC1 | YouPlanner | Low | Документация/состояние | Подтверждено прогоном | Заявлено 1343/1343, фактически 1342/1342 |
| BR-DOC1 | Telegram Bridge | Low | Документация/инвентарь | Подтверждено перебором | AGENTS/README/таблица расходятся: 37 / 45 / 52 строки, фактически 60 файлов |
| BR-STR1 | Telegram Bridge | TBD | Разрешения/поток | **Частично закрыт**: F1 — дефект теста (ONCE/consumed); F2 — недоказан как дефект продукта (изолированное воспроизведение прошло; вероятнее тест/флейк) | `streaming_test`: 2 «ПРОВАЛА»; F2 воспроизведён, в изоляции — проход |

---

## YP-F7 — корневой PUT синхронизации стирает `diaryV1` (High)

**Где:** `C:\Users\Admin\Desktop\youplanner-new\js\sync\sync.js:571-575` (PUT корня), `sync.js:670-735` (`syncBody`).

**Механизм:**
1. `syncBody()` собирает тело строго из известных разделов: `habits`, `records`, `qaza`, `prayer`, `fast`, `qazaLog`, `sleep`, `schedule`, `archive`, `tombstones`, `sectionTs`, `updatedAt`. Ключа `diaryV1` в теле нет.
2. Корневой `PUT FIREBASE_URL + '.json'` заменяет узел целиком (семантика RTDB PUT), а не выполняет merge.
3. Дневник пишет в тот же корень: `diaryV1/<uid>/journals/...` (`js/harness/diary/firebase-repository.js:7`). Любая синхронизация после инициализации дневника удаляет его поддерево.
4. В журнале мока: `GET` корня (#6) → `PUT diaryV1/.../initialization` (#7) → `PUT` корня (#10, тело из GET #6 без `diaryV1`) → `GET` дневника (#11) отдаёт `null` → `prepareMutation` отвечает «Серверный дневник не инициализирован».

**Доказательство:** `C:\Users\Admin\Desktop\youplanner-new\audit-2026-11-19\yp\det-artifacts\fb-request-order-diary.txt`; описание — `audit-2026-11-19\yp\run-log.md:8706`.

**Влияние:** потеря инициализации и событий дневника на всех устройствах; после стирания дневник не может писать, пока не будет инициализирован заново. Это тот же класс, что уже был у `plannerV1`, но для `diaryV1` защита не сделана.

**Минимальный фикс (не применять без одобрения):** при сборке корневого тела сохранять `diaryV1` из последнего прочитанного снимка (или, лучше, вынести дневник в отдельный соседний корень по образцу `FIREBASE_PLANNER_URL`). Обязательное условие: CAS-цикл должен перечитывать снимок и переносить `diaryV1` при каждом повторе, иначе 412-повтор снова потеряет данные.

**Регрессия (2026-11-20, мок RTDB через `audit-2026-11-19/cont/yp2/scenario_diary_root_put_regression.mjs`, журнал `cont/yp2/actions-diary-regression.jsonl`):**
- Прогон повторён 4 раза; 1-й падал на ошибке сценария (`api.firebaseDb.dbGet is not a function` — у мока нет такого метода); 2–4 прогоны дошли до финальных проверок.
- Финальные проверки последнего прогона: `diaryV1/<uid>/journals/<id>/initialization` — **на месте** (ok=true); соседний раздел `habits` — **на месте** (ok=true); финальная сверка ok=true; хронология запросов: `GET … | GET … | PUT … | GET … | GET …-backups | PUT …-backups/<ts> | PUT …` — корневой `PUT` фиксируется.
- **Важный тонк:** после reload клиентская подсистема дневника (`js/harness/diary/index.js`, `journalId || newId('journal', crypto)`) инициализирует journal заново, поэтому потерю от корневого PUT при reload+повторной инициализации замаскировать можно; чистое доказательство стирания по моку остаётся журналом `yp/det-artifacts/fb-request-order-diary.txt` (GET root → PUT `diaryV1/.../initialization` → PUT root без `diaryV1` → GET дневника = null).

**Проектирование фикса (по код-чтению, без правок):** вариант A — добавить `diaryV1` в тело корневого PUT из последнего снимка (`syncBody`); вариант B — вынести дневник в отдельный корень `FIREBASE_DIARY_URL` по образцу planner. Риски варианта A: подмена семантики «раздел в теле» (`publishSectionEnvelope`, `sectionTs`) на дерево целиком; CAS-повтор (5 попыток) должен перечитывать снимок на каждую попытку. Риски варианта B: миграция существующих клиентов, изменение схемы RTDB. Оба требуют обновления RTDB rules и тестов до применения.

---

## YP-F2 — `label role=button` без клавиатурной активации (Medium)

**Где:** `C:\Users\Admin\Desktop\youplanner-new\index.html:379-405` (`#assistant-pdf-btn`, `#assistant-image-btn`), `index.html:571-575` (label загрузки фона, без id, `for="settings-bg-file"`). Управление доступностью — `js/ui/assistant-view.js:1463-1467`; обработчика клавиатуры нет.

**Механизм:** элементы имеют `role="button"` и `tabindex="0"`, но обработчик только `click`; `keydown`/`keyup` для Enter/Space не зарегистрирован. С клавиатуры фокус есть, активации нет.

**Влияние:** пользователь без мыши не может прикрепить PDF/фото или выбрать фон. Это нарушение ожидаемого поведения `role=button`.

**Минимальный фикс:** делегированный `keydown` на контейнере: Enter/Space → `click()` для `[role="button"]`, с `preventDefault()` для Space.

**Регрессия:** Playwright: фокус на `#assistant-pdf-btn`, `Enter` → `filechooser` открылся; `Space` → тоже.

---

## YP-F3 — Enter не отправляет поля вне формы (Medium)

**Где:** `C:\Users\Admin\Desktop\youplanner-new\index.html:501` (`#assistant-key-input`), `index.html:609-613` (`#settings-owner-email`, `#settings-owner-password`); обработчики — `js/ui/assistant-view.js:1258,1313`, `js/events/sync-data-events.js:84`.

**Механизм:** поля не обёрнуты в `<form>`, submit-события нет; `keydown` на Enter не обрабатывается. Кнопки сохранения/входа рядом есть, но привычный Enter не работает.

**Влияние:** дополнительный шаг для клавиатурных пользователей; расходится с поведением остальных полей проекта, где Enter обрабатывается.

**Минимальный фикс:** `keydown` на каждом поле: Enter → соответствующая функция сохранения/входа; не отправлять при `isComposing`.

**Регрессия:** тест: ввод ключа + Enter → ключ сохранён; email/password + Enter → вызван owner sign-in ровно один раз.

---

## YP-F8 — попап уровня за левым краем на десктопе (Low)

**Где:** `C:\Users\Admin\Desktop\youplanner-new\styles\sheets.css:64-75`; базовое правило `.sheet-panel` — `styles/sheets.css:23-40`.

**Механизм:** `#level-sheet .sheet-panel` задаёт `position:fixed; bottom:0; left:0; width:100%`, но не сбрасывает `top:50%` и `transform:translate(-50%,-50%)` базового `.sheet-panel`. На ширине 1440px панель шириной 1408px сдвигается влево на 704px: `x=-704`. На мобильной ширине медиа-запрос сбрасывает `transform`, поэтому дефект маскируется.

**Доказательство:** `audit-2026-11-19\yp\det-artifacts\level-sheet-1440.json`, `det-shots\dbg-level-1440.png`; описание — `run-log.md:8720`.

**Минимальный фикс:** в `#level-sheet .sheet-panel` добавить `top:auto; transform:none;`.

**Регрессия:** геометрия панели на 1440px: `panel.x >= 0` и `panel.x + panel.width <= viewport.width`.

---

## YP-F9 — недельная навигация видна вне главной после сохранения (Low)

**Где:** `C:\Users\Admin\Desktop\youplanner-new\js\ui\main-table.js:259`; скрытие по экрану — `js/ui/router.js:77`.

**Механизм:** `renderMainView()` в ветке «не главный день» безусловно ставит `weekNav.hidden = false`, перекрывая `applyScreen()`, который скрыл навигацию для не-главного экрана. Цепочка: `he-row-save` → `saveHabitPatch` → `renderMainView()`.

**Влияние:** на экране «Привычки» появляются ‹ › «Сегодня»; клики меняют неделю невидимо, при возврате на главную неделя сдвинута без объяснения. Тот же класс — `#main-view-switch` на мобильной ширине.

**Минимальный фикс:** в `renderMainView()` не трогать `#week-nav`/`#main-view-switch`, если текущий экран не `main`; либо вызывать гварды `applyScreen()`.

**Регрессия:** `edit-habits → .edit-save → #week-nav.hidden === true`.

---

## YP-F5 — нативный `confirm` в дневнике (Low)

**Где:** `C:\Users\Admin\Desktop\youplanner-new\js\harness\diary-ui\index.js:28`.

**Механизм:** `canLeave()` использует `confirm('Отбросить несохранённые изменения?')`. В Harness-настройках принят inline-dirty-гвард (F6.2.8), нативный `confirm` блокирует поток и выглядит инородно; в Playwright его нельзя стилизовать, а автотесты вынуждены перехватывать диалог.

**Влияние:** UX-консистентность и тестируемость; потери данных нет.

**Минимальный фикс:** заменить на inline-блок «Отбросить / Остаться», как в настройках Harness.

---

## YP-F1 — двойной `closeModal` (Info)

**Где:** `C:\Users\Admin\Desktop\youplanner-new\js\events\screens-events.js:260-265`, `index.html:1117`.

**Механизм:** `#modal-close` входит в `querySelectorAll('[data-modal-close]')` и получает обработчик; затем на него же вешается второй `addEventListener('click', closeModal)`. `closeModal()` идемпотентен (проверяет `hidden`), поэтому видимого эффекта нет.

**Влияние:** только лишний вызов; не дефект поведения. Оставлено как гигиена.

---

## YP-DOC1 — расхождение числа тестов (Low)

**Где:** `C:\Users\Admin\Desktop\youplanner-new\docs\PROJECT_STATUS.md:51,77`.

**Факт:** документ заявляет «1343 теста, 1343 pass» после Task C (2026-11-18). Фактический прогон на HEAD `2044a77` 2026-11-19: `# tests 1342`, `# pass 1342`, `# fail 0` (`audit-2026-11-19\yp\npm-test-output.txt`).

**Классификация:** drift документации/состояния, не дефект продукта. Либо один тест удалён/объединён после записи, либо цифра была округлена. Требует синхронизации документа с фактическим прогоном.

---

## BR-DOC1 — расхождение инвентаря тестов Bridge (Low)

**Где:** `C:\Users\Admin\Desktop\telegram-bridge\AGENTS.md:82`, `тесты\README.md:8-25`, таблица `тесты\README.md`.

**Факт:**
- `AGENTS.md`: «37 наборов».
- `тесты/README.md` вводный текст: «45 наборов и 3058 проверок».
- Таблица README: 52 строки, сумма заявленных проверок 3883; `hook_test2.py` указан, но на диске его нет.
- Фактически на диске: **60 файлов `тесты/*_test.py`**; 9 файлов не представлены в таблице (`audit_fixes_test`, `fabrika_claim_stress_test`, `harness_docker_test`, `oc_approval_test`, `pythonanywhere_wsgi_test`, `ratelimit_sqlite_test`, `stt_http_test`, `telegram_parity_test`, `ws_broadcast_test`).

**Влияние:** нельзя доверять заявленному числу проверок; новые наборы могли не попасть в документацию. Это не дефект кода, но риск для приёмки.

---

## BR-STR1 — `streaming_test`: два «ПРОВАЛ» (триаж)

**Где:** `C:\Users\Admin\Desktop\telegram-bridge\тесты\streaming_test.py`; логи — `audit-2026-11-19/cont/bridge/baseline-streaming_test.txt`, `baseline-streaming_test_rerun.txt`, `cont/bridge2/streaming_test_2026-11-20.log`.

**Факт (подтверждено воспроизведением, 2 прогона):**
- `permission: «да» владельца -> reply once, файл убран` — reply отправлен (решение `once`), pending-файл (`pending_permission_oc*.json`) оставался на момент проверки.
- `permission: «нет» -> reject, interrupted называет причину` — ожидалось, что `interrupted` возьмёт причину из `_denied` («действие отклонено …»); фактически причина была «запрос прерван» (значение по умолчанию после `pop`), и проверка ожидания reply не прошла.

**Факт (код, `C:\Users/Admin\Desktop\telegram-bridge/модели/oc_server.py`):**
- `_ask_and_reply`: approved→`consume_approval`→granted→`ONCE` (файл с `consumed` остаётся до уборки polling-потоком — ТЗ B5.3); denied→`_remove_pending(path)`→REJECT с причиной «владелец ответил «нет»»; timeout→`_mark_timeout`; waiter-отсутствие→`_reply_reject`.
- interrupted: `reason = self._denied.pop(session_id, None) or "запрос прерван"` — т.е. чистый текст «запрос прерван» возникает, если отказ не успел записать `_denied` до interrupt.
- `_ask_and_reply` — отдельный поток: гонка между reply/отказом и interrupt-обработкой не синхронизирована явно.

**Вердикт (2026-11-20, закрытие triage координатором):**

*Падение 1 — `permission: «да» -> reply once, файл убран`:*
- Дефект: **теста** (ожидание не синхронизировано с проектированием ТЗ B5.3).
- Точная причина: продукт оставляет файл pending после ONCE намертно — статус `consumed` (установленный `consume_approval`) — до уборки polling-потоком; `_ask_and_reply` в ONCE-ветке не делает `_remove_pending`. Тест же проверял `glob_pending() == []` немедленно после ответа — ожидание устарело относительно B5.3.
- Влияние на безопасность/корректность: **не дефект продукта** — fail-deny/once-логика не нарушена; ложный сигнал о pending-файле. Реальное риск-нарушение: нет.
- Минимальное исправление: в тесте — после approved+consumed проверять статус файла (`consumed`) и/или дождаться polling-уборки; не ослабнять once-проверку.
- Регрессионный тест: ONCE → reply=`once`; файл с `status="consumed"` присутствует до cleanup; cleanup pending-а выполняется polling-ом (или тест ждёт его).

*Падение 2 — `permission: «нет» -> reject, interrupted называет причину`:*
- Дефект: **не установлен окончательно** (продукт-код deny-ветки выглядит правильно: `_denied[session_id]` выставляется ДО `_reply_permission(REJECT)`; interrupt забирает причину через `pop` с fallback).
- Точная причина: не подтверждена (вероятнее — гонка/несинхронизация в тестовой цепочке reply→interrupt или неточность ожидания). Фактическое: waiter завершился с fallback-причиной «запрос прерван», т.е. `_denied` на момент interrupt не содержал записи (или был недоступен).
- Влияние: безопасность не нарушена (REJECT ушёл); качество причины отказа для владельца страдает, если причина теряется.
- Минимальное исправление: изолировать поток `_ask_and_reply` vs interrupt (например, фиксировать `_denied` до reply — уже так; добавить тест на deny→interrupt при чистом PermServer).
- Регрессионный тест: deny → REJECT reply; затем interrupt; ожидание `waiter.error` содержит «отклонено» (без fallback).

*Проверки по пункту «Отдельно»:*
- **Consumed-файл после ONCE до polling-уборки:** по коду `_ask_and_reply` ONCE-ветка не удаляет файл (намертно, ТЗ B5.3); файл с `consumed` должен оставаться до polling-уборки. Проверка факта (удаление polling-ом) — вне текущего triage (бот/permissions.py).
- **Порядок `_denied` до reply:** корректен — deny выставляет `_denied` до reply, ONCE снимает `_denied` перед повторным запросом; нарушения нет.
- **Fallback-причина interrupt:** `self._denied.pop(session_id, None) or "запрос прерван"` — штатный fail-safe, когда запись отказа не успела/не была сделана к моменту interrupt (таймаут, ошибка подтверждения, завершившийся prompt). Не дефект per se.
- **Одна причина у обоих падений?** — **Нет**: F1 — про lifecycle/ожидание теста pending-файла; F2 — про источник причины отказа в interrupted. Разные подсистемы/слой.

**Обновлённый статус:** BR-STR1 — **частично закрыт по F1 (дефект теста подтверждён по коду), F2 — закрыт как «недостаточно доказательств»**.

*F2 (обновление по изолированному воспроизведению 2026-11-20):*
- Изолированный прогон `audit_cont/br_str2_isolated.py` (deny → pending-файл → REJECT → interrupt → `_denied` → waiter): **ok**; waiter outcome=`interrupted`, error=`OpenCode: действие отклонено (владелец ответил «нет»)`; причина содержит «отклонено».
- `_denied` содержала причину до interrupt — порядок deny→reply→interrupt корректен.
- Вывод: дефект **продукта** в deny-ветке не подтверждён; вероятнее — тест/окружение/флейк в оригинальном `streaming_test.py`; в чистой изоляции продуктовый путь работает.
- Рекомендация: при пере-прогоне `streaming_test` — дождаться `_ask_and_reply`-потока до ответа и фиксировать причину; продукт не менять без отдельного согласования.

**Влияние:** если F2 подтвердится как продуктовый — гонка/потеря причины отказа; если нет — тест-детект. В любом случае: не ослаблять fail-closed проверки.

---

## Что не является дефектом (зафиксировано, чтобы не переоткрывать)

- `#assistant-shift-enter` — переключатель без `change`-обработчика: значение читается live в `onAssistantInputKeydown` (`js/ui/assistant-view.js`), это замысел.
- Строка привычки на главной без собственного обработчика: данные редактируются в контролах, это замысел.
- `pythonanywhere_app_test` — `ModuleNotFoundError: No module named 'flask'`: среда, не код. Запускать после установки Flask нельзя без одобрения (установка пакетов запрещена).
