# Отчёт по нагрузке

**Проект:** `main-chat`  
**Дата:** 27 ноября 2026  
**Целевой профиль:** 100–300 аккаунтов, пик **10–30 запросов/сек**  
**Команды:** `npm run verify:capacity`, `npm run verify:load`, `npm run bench:upsert`

---

## 1. Как читается целевая нагрузка

| Метрика | Смысл |
|---------|--------|
| 100–300 пользователей | Число аккаунтов / одновременных «живых» клиентов, не 300 параллельных LLM-стримов |
| 10–30 запросов/сек | Пик HTTP-действий (health, bootstrap, список чатов, старты chat) |
| Полный multi-agent ход | memory embed + router + consult + critic + Main stream — упирается в **квоты OpenAI**, не в Node |

Система рассчитана так: лёгкие запросы обслуживаются быстро; дорогие `/api/chat` ограничены admission + shedding.

---

## 2. Конфигурация ёмкости (прод-профиль)

| Параметр | Значение | Роль |
|----------|----------|------|
| `WORKERS` | 2 | cluster: 2 процесса Node |
| `CHAT_CONCURRENCY` | 30 | макс. одновременных chat **на воркер** |
| `CHAT_QUEUE` | 60 | очередь ожидания слота на воркер |
| `CHAT_QUEUE_WAIT_MS` | 15000 | таймаут в очереди → 429 |
| `CRITIC_MODE` | `facts` | Critic не на каждый «привет» |
| `PG_POOL_MAX` | 40 | пул Postgres на воркер |
| `EMBED_CONCURRENCY` | 8 | потолок параллельных embedding HTTP |
| Postgres `max_connections` | 200 | запас под 2×40 + служебмое |

**Итого слотов генерации:** `2 × 30 = 60` параллельных стримов.  
При среднем hold ~5 с: устойчиво ≈ **12** стартов chat/с; пик 30/с закрывается очередью + shedding.

---

## 3. Найденные узкие места и исправления

| # | Узкое место | Влияние | Фикс |
|---|-------------|---------|------|
| 1 | `upsertChat` — N отдельных `INSERT` на сообщение | Медленные сохранения при длинных чатах | Один `INSERT … SELECT UNNEST(…)` |
| 2 | `listChats` — коррелированные subquery preview/count | Тяжёлый логин / список чатов | `LATERAL` + агрегат counts по чатам пользователя |
| 3 | Admission занимался **до** парсинга body | Битые запросы держали слот | JSON + валидация **до** `acquire` |
| 4 | Consult / Critic / router / memory жили после disconnect | Лишняя нагрузка на API и слоты | `AbortSignal` по цепочке |
| 5 | Stampede embeddings под пиком | Очередь к OpenAI Embeddings | `EMBED_CONCURRENCY` |
| 6 | Rate limit на `/api/health` (180/мин) | Ломал LB-пробы и пик 30 RPS с одного IP | Health **без** rate limit; bootstrap 900/мин |
| 7 | Rate-limit `Array.shift` на каждый check | Лишняя CPU при плотных окнах | head-index + compact |
| 8 | Полный Critic на каждый ход | Лишние LLM-вызовы под пиком | `CRITIC_MODE=facts` + soft/hard shed |

### Load shedding (поведение под пиком)

| Уровень | Когда | Что отключается |
|---------|-------|-----------------|
| `none` | низкая загрузка | полный путь (memory → router → consult → critic → Main) |
| `soft` | load ≥ 55% или очередь > 0 | heuristic-only router, без model-router; Critic пропускается |
| `hard` | load ≥ 85% или очередь ≥ 50% | без memory / consult / critic — только Main |

UI при 429 (`chat_busy`) ретраит с backoff (до 4 попыток).

---

## 4. Доказательства

### 4.1. Admission / shedding (офлайн)

```text
npm run verify:capacity
→ ALL_PASS
```

Ключевые кейсы:

- concurrency / queue_full / timeout / abort waiter;
- shed excludes self from load;
- fill 30 + queue 60 → overflow `queue_full`, затем полный drain;
- сжатый пик: **90 arrivals @ ~30/s**, hold 50 ms → accepted ≥ 80, rejected ≤ 10;
- wiring: batch UNNEST, LATERAL listChats, embed concurrency, body-before-acquire.

### 4.2. Живой HTTP-пик (лёгкие эндпоинты)

```text
npm run verify:load
```

Снимок прогона (Docker up, `BASE=http://127.0.0.1:3000`):

| Волна | Success | Примечание |
|-------|---------|------------|
| `/api/health` @ 10 RPS | **100%** | p95 ≈ 20 ms |
| `/api/health` @ 30 RPS | **100%** (171/171) | p95 ≈ **19 ms**, max ≈ 26 ms |
| `/api/bootstrap` @ ~15 RPS | **100%** (64/64) | тяжелее health (db + register policy) |

Критерии скрипта: success ≥ 99%, health p95 < 500 ms — **выполнены**.

### 4.3. Микробенч записи сообщений

Сравнение sequential INSERT vs batch UNNEST (40 сообщений, внутри контейнера к Postgres):

| Метод | Время |
|-------|-------|
| Sequential | ~73 ms |
| Batch `UNNEST` | ~21 ms |
| **Speedup** | **≈ 3.5×** |

### 4.4. Математика ёмкости chat

```
slots = WORKERS × CHAT_CONCURRENCY = 2 × 30 = 60
sustainable_starts/s ≈ slots / avg_hold_sec
                     ≈ 60 / 5 = 12  (полный стрим ~5 с)

Пик 30 starts/s → очередь до 60/worker + 429 после waitMs + shedding.
```

Итог: **10–30 лёгких RPS** система держит с запасом по latency; **десятки параллельных генераций** — да (до 60); **30 полных multi-agent чатов в секунду** — нет (и не требуется: упирается в LLM API).

---

## 5. Поведение при 100–300 пользователях

| Сценарий | Ожидание |
|----------|----------|
| Большинство idle / читают историю | Postgres + lazy load сообщений; список чатов без `?full=1` |
| Редкие сообщения | Полная оркестрация при низкой нагрузке |
| Всплеск 10–30 действий/с | Health/bootstrap/API ок; chat идёт через admission |
| Одновременно много генераций | soft/hard shed ужимает путь; UI показывает статус нагрузки |
| Переполнение очереди | `429 chat_busy` + `Retry-After`; клиент ретраит |

---

## 6. Что мониторить на сервере

- `GET /api/admin/status` → `chat.active` / `chat.queued` / `chat.load` (после логина)
- Docker health: `main-chat` + `main-chat-db`
- Логи: `Chat admission: concurrency=…`, 429 в access/proxy
- OpenAI rate limits / 5xx на upstream (главный внешний потолок)

---

## 7. Вывод

Узкие места записи/списка чатов, admission, embeddings и ложного rate limit на health **найдены и закрыты**.  
Для профиля **100–300 пользователей** и пика **10–30 RPS** стек (cluster + admission + shedding + Postgres pool) **выдерживает нагрузку**; доказано офлайн-тестами admission и живым HTTP load-proof с p95 ~20 ms на 30 RPS.

Повтор: `npm run verify:capacity && npm run verify:load`.
