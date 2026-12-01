# API для 1С и клиентского приложения

Все запросы от 1С идут с заголовком `X-Api-Key: <INTEGRATION_API_KEY>`, тело в JSON, время в ISO 8601 (UTC).
1С передаёт серверу рейсы, накладные и привязку водителей. Обратно в 1С ничего не отправляется.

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

Местоположение в 1С **не отправляется** (решение заказчика 01.12.2026). Подтверждённые точки клиент получает напрямую с сервера, см. ниже.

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
`{ "type": "waybill_location_updated", "clientId", "waybillNumber", "title", "body", "locationText", "updatedAt", "next" }`.
