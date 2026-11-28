# Отчёт по надёжности (готовность к выгрузке на сервер)

**Проект:** `main-chat`  
**Дата:** 27 ноября 2026  
**Стек:** Node 22 · Docker Compose · PostgreSQL 16 + pgvector · cluster (`WORKERS=2`)  
**Смежные отчёты:** `security_report.md`, `load_report.md`, `agents_report.md`, `rag_report.md`

---

## 1. Цель

Показать, что **оркестрация агентов**, **RAG (семантическая память)**, **Postgres** и **Docker** работают согласованно и система готова к выкладке на сервер за reverse proxy (Caddy).

---

## 2. Архитектура в проде

```
Клиент (UI)
    ↓ HTTPS
Caddy (TLS, loopback → :3000)
    ↓
main-chat (cluster.mjs → 2× server.mjs)
    ↓
Postgres + pgvector (internal network, не торчит наружу в prod overlay)
    ↓
OpenAI API (chat / responses+web_search / embeddings / transcribe)
```

Файлы выкладки:

| Файл | Назначение |
|------|------------|
| `Dockerfile` | `node:22-alpine`, `CMD ["node", "cluster.mjs"]`, USER `node`, HEALTHCHECK |
| `docker-compose.yml` | app + `pgvector/pgvector:pg16`, healthchecks, restart |
| `docker-compose.prod.yml` | bind `127.0.0.1:3000`, `COOKIE_SECURE`, `TRUST_PROXY`, лимиты памяти, capacity env |
| `deploy/Caddyfile` | HTTPS, SSE timeouts, security headers |
| `scripts/backup-db.sh` | `pg_dump` → gzip, chmod 600 |
| `scripts/ensure-env.mjs` | сильный `POSTGRES_PASSWORD`, дефолты capacity |
| `scripts/sync-db-password.sh` | если volume старше `.env` |

---

## 3. Оркестрация агентов

### 3.1. Состав

| # | Агент | Роль | Модель (текущий bootstrap) |
|---|-------|------|----------------------------|
| 1 | **Main** | Ответ пользователю (SSE) | `gpt-6-luna` |
| 2 | **Internet Consult** | Web search brief | `gpt-6-sol` |
| 3 | **Critic** | Анти-галлюцинации / quality gate | `gpt-6-luna`, mode **`facts`** |

Цепочка хода:

```
profile → memory (RAG) → router → [consult?] → [critic?] → Main stream
```

При сбое Consult/Critic ход **не падает**: Main отвечает с статусом `*_failed` в SSE.

Под нагрузкой: soft/hard shedding (см. `load_report.md`).

### 3.2. Доказательства оркестрации

**Живой bootstrap** (`GET /api/bootstrap`):

```json
{
  "ok": true,
  "orchestration": true,
  "agentCatalog": [
    { "id": "main", "status": "active" },
    { "id": "consult", "status": "active", "model": "gpt-6-sol" },
    { "id": "critic", "status": "active", "model": "gpt-6-luna", "mode": "facts" }
  ],
  "features": {
    "orchestration": true,
    "postgres": true,
    "auth": true,
    "history": true,
    "memory": true
  },
  "registerMode": "first",
  "registerAllowed": false
}
```

**Состав system prompt** (`npm run verify:prompt` / `_verify_prompt_compose.mjs`):

```json
{
  "ok": true,
  "staticOk": true,
  "composed": {
    "hasProfile": true,
    "hasMemory": true,
    "hasConsult": true,
    "hasCritic": true
  },
  "oldBugDemo": {
    "profileWiped": true,
    "memoryWiped": true
  }
}
```

Смысл: правильная цепочка **сохраняет** profile + memory после Consult/Critic; старый баг (reset на `mainPrompt`) воспроизводится как контроль и в коде **отсутствует** (`withConsultBrief(systemContent, …)`).

Логи контейнера:

```text
Orchestration: on
Consult: gpt-6-sol
Critic: gpt-6-luna
Chat admission: concurrency=30 queue=60 waitMs=15000
```

(Два блока логов = два cluster worker.)

---

## 4. RAG (долговременная семантическая память)

Не классический document-RAG, а **recall по истории чатов + профилю** через pgvector.

| Компонент | Реализация |
|-----------|------------|
| Хранилище | `memory_chunks`, `vector(1536)`, индекс **HNSW** |
| Embeddings | `text-embedding-3-small` |
| Ingest | сообщения + `about`; incremental по `content_hash` |
| Retrieve | cosine, `MEMORY_TOP_K`, `MEMORY_MIN_SCORE`, exclude текущего чата |
| Augment | блок Long-term memory в system prompt Main (+ в Critic) |

Доказательства:

- Лог: `Memory: on (text-embedding-3-small)`, `[memory] backfill done: …`
- Bootstrap: `features.memory: true`
- Prompt compose: `hasMemory: true`
- Под hard shed memory пропускается (защита пика)
- AbortSignal на search/embed при обрыве клиента
- Подробный разбор: `rag_report.md`

---

## 5. База данных

| Проверка | Статус |
|----------|--------|
| Image | `pgvector/pgvector:pg16` |
| Healthcheck | `pg_isready` → container **healthy** |
| App health | `{"ok":true,"db":{"ok":true,"configured":true}}` |
| Схема | users, sessions (hash), chats, messages, memory_chunks |
| Расширение | `CREATE EXTENSION vector` на старте |
| Пул | `PG_POOL_MAX=40` / worker; Postgres `max_connections=200` |
| Auth | регистрация закрыта (`first`, аккаунт уже есть) |
| Бэкап | `scripts/backup-db.sh` → `backups/*.sql.gz` (gitignore) |

Инициализация: retry при старте Postgres (`bootDbWithRetry`), graceful shutdown + `closeDb`.

Если после смены пароля в `.env` volume старый — `scripts/sync-db-password.sh` (безопасно через psql variables).

---

## 6. Docker — живое состояние

Снимок `docker compose ps` на момент отчёта:

| Container | Status | Порты |
|-----------|--------|-------|
| `main-chat` | **Up (healthy)** | `0.0.0.0:3000→3000` (локально; в prod overlay — только `127.0.0.1`) |
| `main-chat-db` | **Up (healthy)** | `5432` **только внутри сети compose** |

Entrypoint приложения: `cluster.mjs` (подтверждено Dockerfile + лог `[cluster] … workers=2` при полном старте).

Автопроверки инфраструктуры:

```text
npm run verify:capacity
→ Dockerfile starts cluster
→ compose prod capacity env
→ docker/files present
→ ALL_PASS
```

---

## 7. Чеклист выгрузки на сервер

1. Скопировать проект, `cp .env.example .env` → `node scripts/ensure-env.mjs` → вписать `AI_API_KEY`.
2. Задать `DOMAIN`, в prod overlay уже: `COOKIE_SECURE=1`, `TRUST_PROXY=1`, capacity knobs.
3. Поднять:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
   ```
4. DNS A/AAAA → сервер; Caddy:
   ```bash
   caddy run --config deploy/Caddyfile
   ```
5. Проверить: `curl -s http://127.0.0.1:3000/api/health`
6. Cron бэкапа: `./scripts/backup-db.sh /var/backups/main-chat`
7. После первого аккаунта регистрация закрыта (`ALLOW_REGISTER=first`) — или выставить `0`.

После обновления с hash-сессиями: пользователям нужен **повторный логин**.

---

## 8. Сводка доказательств «готово»

| Подсистема | Доказательство | Результат |
|------------|----------------|-----------|
| Оркестрация | bootstrap `agentCatalog` + `verify:prompt` | Main/Consult/Critic active; prompt не затирается |
| RAG | Memory on + backfill + prompt `hasMemory` | pgvector recall в цепочке |
| Postgres | health db.ok + container healthy | Готов |
| Docker / cluster | healthy app, 2 workers, admission в логах | Готов |
| Нагрузка | `verify:load` 30 RPS 100% | См. `load_report.md` |
| Безопасность | `verify:security` ALL_PASS | См. `security_report.md` |

---

## 9. Вывод

Система **согласована и работоспособна**: агенты оркестрируются, RAG подключён к Postgres/pgvector, Docker-стек healthy, прод-оверлей и Caddy описаны.  
Узкие места нагрузки и базовые дыры безопасности закрыты отдельными отчётами.  
**К выгрузке на сервер готов** при наличии валидного `AI_API_KEY`, сильного `POSTGRES_PASSWORD` и reverse proxy с HTTPS.

Регрессии перед релизом:

```bash
npm run verify:security
npm run verify:capacity
npm run verify:prompt
npm run verify:load
curl -s http://127.0.0.1:3000/api/health
curl -s http://127.0.0.1:3000/api/bootstrap
```
