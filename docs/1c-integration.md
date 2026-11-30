# Обмен с 1С

Все запросы от 1С идут с заголовком `X-Api-Key: <INTEGRATION_API_KEY>`, тело в JSON, время в ISO 8601 (UTC).
Поддержаны оба направления, так как текущий механизм интеграции ещё не уточнён: сервер может сам отправлять
статусы в HTTP-сервис 1С (`ONEC_URL`), а может отдавать их 1С по запросу.

## 1С → сервер

### Создать или обновить рейс
`PUT /api/1c/trips/{ID рейса в 1С}`

```json
{
  "number": "МР-101",
  "route": "Бишкек — Москва",
  "routeCode": "BISHKEK-MOSCOW",
  "departureDate": "2026-11-29",
  "vehicle": "Volvo 01KG123ABC",
  "waybills": [{ "number": "WB-0001", "clientId": "C-15" }],
  "driverExternalId": "000123",
  "status": "in_transit"
}
```

`driverExternalId` (код водителя в 1С) или `driverPhone` — привязка водителя при выезде. Поля водителя и статуса необязательны.
Накладные добавляются или переносятся в этот рейс по номеру. `clientId` нужен для push клиенту.

### Привязать, заменить или отвязать водителя
`POST /api/1c/trips/{ID}/driver` с телом `{ "driverExternalId": "000456", "reason": "Замена в Актобе" }`.
Пустое тело отвязывает водителя. Если водитель уже привязан к другому активному рейсу, ответ `409 DRIVER_BUSY`.

### Статус рейса
`POST /api/1c/trips/{ID}/status` с телом `{ "status": "arrived" }`.
Статусы: `planned`, `in_transit`, `arrived` (Прибыл), `completed` (Завершён), `cancelled`. Последние три закрывают рейс: передача координат прекращается, водитель отвязывается.

## Сервер → 1С

После подтверждения точки логистом формируется сообщение (одно на рейс, 1С распространяет его на все накладные):

```json
{
  "type": "trip_location_confirmed",
  "pointId": 42,
  "tripExternalId": "TR-001",
  "tripNumber": "МР-101",
  "waybills": ["WB-0001", "WB-0002"],
  "checkpointCode": "KZ_TERRITORY",
  "locationText": "На территории Казахстана",
  "recordedAt": "2026-11-30T04:00:30.000Z",
  "slotAt": "2026-11-30T04:00:00.000Z",
  "confirmedAt": "2026-11-30T04:20:00.000Z",
  "confirmedBy": "Айгуль Логист (logist)",
  "next": { "checkpointCode": "KZ_RU_BORDER", "phrase": "На границе Казахстана с Россией", "expectedAt": "2026-12-02T04:00:30.000Z" }
}
```

**Вариант А — сервер вызывает 1С.** Задайте `ONEC_URL` (и `ONEC_USER`/`ONEC_PASSWORD` для Basic-авторизации). Сервер отправляет `POST` на этот адрес; при ошибке повторяет с паузой 1, 2, 4… минут, но не реже раза в час. Ответ 2xx считается доставкой. `pointId` уникален — по нему 1С может отбрасывать повторы.

**Вариант Б — 1С опрашивает сервер.** `GET /api/1c/location-updates?after={последний полученный id}&limit=200` возвращает массив тех же сообщений с полем `id` в порядке возрастания. 1С хранит последний `id` и запрашивает следующие.

## Для приложения Red Express и личного кабинета

`GET /api/client/waybills/{номер}/location`:

```json
{
  "waybill": "WB-0001",
  "trip": { "number": "МР-101", "route": "Бишкек — Москва", "status": "in_transit" },
  "current": { "text": "На территории Казахстана", "updatedAt": "30.11.2026, 10:00", "recordedAt": "2026-11-30T04:00:30.000Z" },
  "next": { "text": "На границе Казахстана с Россией", "expectedAt": "02.12.2026" },
  "history": [ { "text": "На территории Казахстана", "updatedAt": "30.11.2026, 10:00", "recordedAt": "…" } ]
}
```

Данные водителя не передаются. `lat`/`lon` появляются только при `CLIENT_SHOW_MAP=true`.

Настройка push клиента: `GET` / `PUT /api/client/clients/{clientId}/push` с телом `{ "enabled": false }`.
Сами push рассылает бэкенд приложения Red Express: сервер отправляет на `CLIENT_NOTIFY_WEBHOOK_URL` сообщение
`{ "type": "waybill_location_updated", "clientId", "waybillNumber", "title", "body", "locationText", "updatedAt" }`.
