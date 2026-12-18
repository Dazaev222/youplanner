> **АРХИВ. Исторический отчёт об исправлении YP-F7 (2026-11-24).** Документ не
> обновляется и не является актуальным состоянием проекта. Текущее состояние —
> [СТАТУС](../СТАТУС.md).

# YP-F7 — сохранение diaryV1 при корневом PUT

Дата работы: 2026-11-23 — 2026-11-24.
Рабочий корень: `C:\Users\Admin\Desktop\youplanner-new`.
Исходный HEAD: `2044a77`.

## Границы и исходное состояние

- Разрешены только `js/sync/sync.js`, sync-тесты и этот отчёт.
- Commit/push/deploy и обращения к реальной Firebase/сети не выполняются.
- В рабочей копии есть чужие незакоммиченные изменения документации (включая `README.md`, удалённые документы и `audit-2026-11-19/`); они не изменяются.
- Обязательно прочитаны: `README.md`, `package.json`, `audit-2026-11-19/cont/FINDINGS.md` (§YP-F7), `js/harness/diary/firebase-repository.js`, `js/sync/sync.js` целиком.

Фактическая команда проверки состояния:

```text
git status --short && git rev-parse --short HEAD
```

Результат: HEAD `2044a77`; рабочее дерево содержит чужие изменения `.gitignore`, документации и `tests/docs-architecture.test.mjs`, а также untracked `audit-2026-11-19/`, `docs/PROJECT_SPEC.md`, `docs/PROJECT_STATUS.md`, `docs/tz/`. Эти файлы не трогаются.

## Подтверждённая причина

`syncBody()` (`js/sync/sync.js:670-735` на исходном HEAD) не включает `diaryV1`. Корневой `PUT` (`js/sync/sync.js:571-575`) заменяет RTDB-узел целиком, поэтому прочитанное поддерево дневника исчезает. При этом CAS-цикл уже перечитывает снимок после 412, но `previous` не попадает в тело PUT.

## План проверки

1. Добавить `tests/diary-root-sync.test.mjs` на `node:test` и `loadApp` с mock fetch без сети.
2. Показать RED на исходном продуктовом коде: точное содержимое `initialization` и события дневника теряется после корневого PUT.
3. Проверить конкурентную запись `diaryV1` между GET и PUT, throttle бэкапов (`previous=null`), пустой корень и транспорт без ETag.
4. Внести минимальный фикс только в `js/sync/sync.js`, повторить целевой тест и `npm test`.
5. Зафиксировать итоговые строки и остаточные риски.

## RED до фикса

Добавлен `tests/diary-root-sync.test.mjs`: 6 тестов на `node:test`, общая песочница `loadApp`, in-memory mock fetch. Реальная сеть и Firebase не используются; reload/повторная инициализация дневника не выполняются.

Первая команда:

```text
node --test tests/diary-root-sync.test.mjs
```

Первый результат: `tests 6`, `pass 1`, `fail 5`, exit code 1. Пять проверок не находили `diaryV1` в корневом PUT. CAS-мок в этой версии ошибочно выполнял чужую запись на каждом PUT и давал пять 412; ошибка мока исправлена на одну запись между первым GET и первым PUT.

Повторная команда:

```text
node --test tests/diary-root-sync.test.mjs
```

Фактический результат после исправления мока: `tests 6`, `pass 1`, `fail 5`, exit code 1.

- Падают: сохранение `initialization`/события; снимок из `syncFromCloud` при throttled backup; fallback при `previous=null`; свежий `diaryV1` после 412; сохранение без ETag.
- Проходит: свежий GET пустого корня не добавляет `diaryV1`.
- CAS-тест дошёл до `412 → GET → 200` и подтвердил ETag перечитывания, но второй PUT содержал `diaryV1: undefined`.
- Node вывел предупреждение окружения `UNDICI-EHPA: EnvHttpProxyAgent is experimental`; на исход теста оно не влияет, обращений к сети не было.

## Минимальный фикс и GREEN

Изменён только `js/sync/sync.js`:

- `syncFromCloud()` читает корень через `fetchCloudNode()`, поэтому стартовая сверка тоже запоминает снимок.
- `fetchCloudNode()` сохраняет последний реально прочитанный снимок в `lastCloudSnapshot`; пустой/невалидный JSON-узел обнуляет его.
- Корневой PUT передаёт в `syncBody()` `lastCloudSnapshot`; `fetchCloudNode()` обновляет его вместе с ETag на каждом GET, включая backup GET и 412-перечитывание. Это выбирает наиболее свежий снимок и корректно отличает пустой корень от отсутствия чтения.
- `syncBody()` копирует в тело только `diaryV1` из выбранного снимка. Раздел не участвует в локальном доменном слиянии и не получает `sectionTs`.

Команда после фикса:

```text
node --test tests/diary-root-sync.test.mjs
```

Фактический результат: `tests 6`, `pass 6`, `fail 0`, exit code 0. Предупреждение `UNDICI-EHPA` остаётся только предупреждением окружения.

Финальное уточнение: PUT всегда берёт `lastCloudSnapshot`, а не `previous || lastCloudSnapshot`. Снимок и ETag обновляются одним успешным чтением; `null` после пустого GET остаётся авторитетным пустым снимком. Это исключает выбор старого `previous` при параллельном свежем чтении.

Финальная целевая команда:

```text
node --test tests/diary-root-sync.test.mjs
```

Результат: exit code 0; `tests 6`, `pass 6`, `fail 0`; длительность `1752.1572 ms`.

Финальная группа core-sync регрессий:

```text
node --test tests/diary-root-sync.test.mjs tests/sync.test.mjs tests/sync-retry.test.mjs tests/sync-cas-write-failure.test.mjs tests/sync-merge.test.mjs tests/planner-sync.test.mjs tests/habits-archive-sync.test.mjs tests/diary-sync.test.mjs
```

Результат: exit code 0; `tests 137`, `pass 137`, `fail 0`; длительность `11067.7876 ms`. Полный TAP-лог: `C:\Users\Admin\.qoder\tmp\C--Users-Admin-Documents-Qoder-2026-11-23-329632c3\tool-outputs\session-329632c3-286c-499e-962f-7fc512364674\b9eisl65v.output`.

## Полный npm test после фикса

Команда:

```text
npm test
```

Фактический результат: exit code 1; `tests 1351`, `pass 1349`, `fail 2`, `cancelled 0`, `skipped 0`; длительность `106056.2932 ms`. Полный TAP-лог сохранён инструментом в `C:\Users\Admin\.qoder\tmp\C--Users-Admin-Documents-Qoder-2026-11-23-329632c3\tool-outputs\session-329632c3-286c-499e-962f-7fc512364674\b6207a66t.output`.

Падения не относятся к YP-F7 и находятся вне разрешённой области:

1. `tests/diary-statistics.test.mjs:220`, тест «рекорд сохраняет происхождение: начальная серия или наблюдённый интервал»: фактически `completed`, ожидалось `current`.
2. `tests/smoke.test.mjs:159`, тест «нет дублей верхнеуровневых объявлений между скриптами»: `дубль объявления: function sanitizeInterval`.

В ходе работы в рабочем дереве появились дополнительные чужие изменения `js/harness/diary/analysis.js`, `js/harness/diary/statistics.js`, `js/ui/assistant-diary-context.js`, `tests/assistant-diary-context.test.mjs`, `tests/diary-analysis.test.mjs`, `tests/diary-statistics.test.mjs`. Они не изменялись в рамках этой задачи. Для YP-F7 изменение других файлов не требуется; полный GREEN заблокирован посторонним состоянием рабочей копии.

## Релевантные sync-тесты

Команда:

```text
node --test "tests/*sync*.test.mjs"
```

Фактический результат: exit code 0; `tests 156`, `pass 156`, `fail 0`; длительность `13237.2592 ms`. Полный TAP-лог: `C:\Users\Admin\.qoder\tmp\C--Users-Admin-Documents-Qoder-2026-11-23-329632c3\tool-outputs\session-329632c3-286c-499e-962f-7fc512364674\b24i71rz0.output`.

## Изолированная проверка посторонних падений

Команды:

```text
node --test tests/diary-statistics.test.mjs
node --test --test-name-pattern="нет дублей верхнеуровневых объявлений между скриптами" tests/smoke.test.mjs
```

Результаты на актуальном состоянии:

- `diary-statistics.test.mjs`: exit code 0, `pass 15`, `fail 0`. Падение из полного прогона не воспроизвелось; посторонние файлы менялись во время работы.
- Выбранный smoke-тест: exit code 1, `pass 0`, `fail 1`, тот же дубль `function sanitizeInterval`.
- Поиск по `js/` подтвердил два объявления вне разрешённой области: `js/harness/diary/analysis.js:38` и `js/ui/assistant-diary-context.js:59`.

## Финальный полный npm test

После последнего уточнения выбора снимка продукт больше не изменялся. Команда:

```text
npm test
```

Фактический результат: exit code 1; `tests 1357`, `pass 1351`, `fail 6`, `cancelled 0`, `skipped 0`; длительность `99485.4427 ms`. Полный TAP-лог: `C:\Users\Admin\.qoder\tmp\C--Users-Admin-Documents-Qoder-2026-11-23-329632c3\tool-outputs\session-329632c3-286c-499e-962f-7fc512364674\b9s7nk2v9.output`.

Шесть падений относятся к добавляемым/изменяемым посторонними тестам и не к YP-F7:

- `tests/keyboard-accessibility.test.mjs:42` — Enter/Space не открывают выбор файла.
- `tests/keyboard-accessibility.test.mjs:72` — Enter не сохраняет ключ ассистента.
- `tests/settings-owner.test.mjs:89` — отсутствует продуктовый `keydown`-обработчик email.
- `tests/smoke.test.mjs:149` — дубль `function sanitizeInterval`.
- `tests/sync-render.test.mjs:481` и `tests/sync-render.test.mjs:496` — навигация главного экрана вне главного экрана (YP-F9).

Промежуточный второй полный прогон до финального уточнения дал `tests 1355`, `pass 1351`, `fail 4`; лог `C:\Users\Admin\.qoder\tmp\C--Users-Admin-Documents-Qoder-2026-11-23-329632c3\tool-outputs\session-329632c3-286c-499e-962f-7fc512364674\b52qh6fzn.output`. Состав тестов и чужие файлы менялись между прогонами. Все 6 YP-F7-тестов в финальном полном прогоне прошли.

## Итоговые строки и остаточные риски

Точные строки финального фикса:

- `js/sync/sync.js:239` — стартовая сверка читает корень через `fetchCloudNode()`.
- `js/sync/sync.js:570` — корневой PUT строит тело из `lastCloudSnapshot`.
- `js/sync/sync.js:726-728` — `syncBody()` переносит `diaryV1` из снимка.
- `js/sync/sync.js:934` — модульное состояние последнего прочитанного снимка.
- `js/sync/sync.js:946-954` — `fetchCloudNode()` обновляет ETag и снимок; пустой узел обнуляет снимок.
- `tests/diary-root-sync.test.mjs:154,174,191,206,223,261` — шесть регрессий YP-F7.

Ограничения и риски:

- Минимальный фикс не требует изменений других файлов; blocker для YP-F7 отсутствует.
- Без ETag сервер не может отклонить условную запись. Тест подтверждает сохранение прочитанного `diaryV1` и отсутствие выдуманного `If-Match`, но не защиту от одновременной чужой записи в таком транспорте.
- Реальная Firebase и Rules не проверялись согласно ограничению задачи; CAS проверен in-memory моком.
- `lastCloudSnapshot` живёт в памяти сессии. После reload первый корневой GET выполняется до PUT штатным gate `cloudReady`; throttle использует снимок только внутри текущей сессии.
- Фикс намеренно сохраняет только `diaryV1`. Прочие неизвестные ключи корня по-прежнему не переносятся в `syncBody()`; вынос дневника в отдельный корень не выполнялся.
- Полный `npm test` не зелёный из-за чужих изменений и новых тестов вне YP-F7; целевой и core-sync наборы полностью проходят.
