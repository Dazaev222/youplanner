# Интеграция YouPlanner с Harness

> **АРХИВ.** Исторический контракт удалённого PWA-пульта Harness; не является
> действующим. Клиентская часть Harness удалена из YouPlanner, а канонический
> протокол принадлежал Telegram Bridge. Актуальное состояние — [СТАТУС](../СТАТУС.md).

Этот документ описывает **клиентскую сторону** YouPlanner. Точные пути, схемы,
переходы и Rules общего протокола принадлежат Telegram Bridge и хранятся в
[каноническом контракте](../../../telegram-bridge/документация/контракты/HARNESS-FIREBASE.md).

## Роль YouPlanner

YouPlanner — пульт владельца:

1. выбирает устройство;
2. создаёт `run_task` от `issuer: owner`;
3. показывает execution и terminal result;
4. показывает approvals и записывает решение владельца;
5. показывает желаемую и применённую access-policy.

YouPlanner не запускает инструменты, не потребляет approval и не пишет result.
Эти действия принадлежат устройству Bridge.

## Клиентские модули

| Модуль | Ответственность |
|---|---|
| `js/harness/firebase.js` | Auth REST, пути, request/ETag, команды, approvals, подписки |
| `js/harness/commands.js` | создание и отправка команды, actionId, ожидание |
| `js/harness/approvals.js` | очередь pending, свежая сверка, одно диалоговое окно |
| `js/harness/access.js` | режим доступа, подтверждение unrestricted, наблюдение |
| `js/harness/index.js` | композиция, lifecycle, восстановление после reconnect |
| `js/harness/diary/` | отдельный домен Дневника; не является исполнителем Harness |

## Команда

`makeCommand()` строит envelope и digest только в `firebase.js`:

- `commandId` — случайный устойчивый id;
- canonical JSON `{schemaVersion:1,type,params,deviceId}` → SHA-256;
- `createdAt` — серверное время, с fallback на клиентские часы только для TTL;
- `expiresAt = createdAt + 15 минут`;
- `issuer = owner`;
- запись create-only.

`createdAt` в Rules не должен быть в будущем. Клиентский fallback допускается
только как консервативный расчёт TTL; авторитетное время — Rules/server timestamp.

## Approvals

- Узел создаёт устройство без `decision`/`consumedAt`.
- YouPlanner пишет PATCH `{decision, decidedAt}`: `approved` или `rejected`.
- RTDB REST PATCH не поддерживает `If-Match`; одноразовость, свежесть и совпадение
  policy version/requestId обеспечивают Rules.
- После timeout/412 клиент перечитывает тот же `approvalId` и показывает победившее
  решение, а не повторяет запись вслепую.
- Просроченный или уже решённый approval не даёт нового разрешения.
- Потребление выполняет только устройство, CAS-ом и с проверкой digest/access.

## Access-v1

Режимы: `safe`, `medium`, `unrestricted`. Для `unrestricted` требуется отдельное
подтверждение `kind = unrestricted_windows_v1`, привязанное к `requestId` и владельцу.

YouPlanner пишет только `bridge/access_policy/{ownerUid}/{deviceId}` и читает
`bridge/access_status/{ownerUid}/{deviceId}`. Статус содержит applied/observed
версию, режим, состояние, причину, `agentSessionId` и Docker-состояние. Статус
`blocked`/`error` не означает, что активный эффект уже остановлен; это важно
показывать честно.

## Результаты и исход

Terminal result создаётся один раз на `attemptId`:

- `succeeded`, `failed`, `cancelled`, `expired`, `outcome_unknown`;
- `outcome_unknown` означает, что эффект мог произойти, но исход не доказан;
- unknown нельзя автоматически или молча повторять как обычный failed;
- UI различает terminal result и доставку, повторное открытие не перезапускает команду.

## Проверки интеграции

- `tests/harness-access.test.mjs` — клиентский access-v1, схема и Service Worker assets;
- `tests/harness-*.test.mjs` — команды, approvals, lifecycle и reconnect;
- Bridge `тесты/harness_client_test.py` — пути, схемы, CAS, create-only;
- Bridge `тесты/harness_agent_test.py` и `harness_lifecycle_test.py` — исполнитель;
- Bridge `database.rules.json` — авторизация и серверные инварианты.

Живые Firebase Rules и двухустроственная доставка в текущей герметичной приёмке
не проверялись. Перед production нужен отдельный ограниченный тест владельца.
