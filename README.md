# Main Chat

Личный чат-агент (**Main** + **Internet Consult** + **Critic**) с Postgres/pgvector, аккаунтами и долговременной памятью.

Репозиторий: [github.com/nurimadi84-coder/main-chat](https://github.com/nurimadi84-coder/main-chat)

## Отчёты (сдача)

| Отчёт | Файл |
|-------|------|
| Безопасность (базовый уровень) | [security_report.md](./security_report.md) |
| Нагрузка (100–300 юзеров, пик 10–30 RPS) | [load_report.md](./load_report.md) |
| Надёжность / готовность к серверу | [production_report.md](./production_report.md) |
| Агенты (Consult + Critic) | [agents_report.md](./agents_report.md) |
| RAG / семантическая память | [rag_report.md](./rag_report.md) |

Проверки перед сдачей:

```bash
npm run verify:security
npm run verify:capacity
npm run verify:prompt
npm run verify:load          # нужен запущенный docker compose
```

> Секреты (`AI_API_KEY`, пароль БД) только в локальном `.env` — в git не коммитятся. Шаблон: `.env.example`.

## Быстрый старт (локально)

```bash
cp .env.example .env
node scripts/ensure-env.mjs   # сгенерирует сильный POSTGRES_PASSWORD
# Впишите AI_API_KEY в .env

docker compose up -d --build
# UI: http://127.0.0.1:3000
```

Первый визит: создайте аккаунт (регистрация в режиме `ALLOW_REGISTER=first` открыта только пока нет пользователей).

> **Важно:** `POSTGRES_PASSWORD` применяется Postgres **только при первом создании volume**. Если раньше поднимали стек с паролем `mainchat`, либо верните тот же пароль в `.env`, либо сбросьте данные: `docker compose down -v` (удалит чаты!).

## Продакшн на сервере

1. Скопируйте проект на сервер, настройте `.env`:

   ```bash
   node scripts/ensure-env.mjs
   # AI_API_KEY=...
   # ALLOW_REGISTER=first   # после первого аккаунта закроется сама
   # DOMAIN=chat.example.com
   ```

2. Поднимите стек только на loopback + прод-оверлей:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
   ```

   Приложение слушает `127.0.0.1:3000`. Postgres с хоста не торчит наружу.

3. HTTPS через Caddy (автосертификаты):

   ```bash
   # DNS A-запись DOMAIN → IP сервера
   export DOMAIN=chat.example.com
   caddy run --config deploy/Caddyfile
   ```

   В прод-оверлее уже включены `COOKIE_SECURE=1` и `TRUST_PROXY=1`.

4. Бэкап БД (cron раз в сутки):

   ```bash
   chmod +x scripts/backup-db.sh
   ./scripts/backup-db.sh /var/backups/main-chat
   ```

### Полезные команды

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs -f main-chat
curl -s http://127.0.0.1:3000/api/health
docker compose down          # остановить
```

## Переменные окружения

| Ключ | Смысл |
|------|--------|
| `AI_API_KEY` | ключ OpenAI (обязателен) |
| `POSTGRES_PASSWORD` | пароль БД (обязателен, не `mainchat`) |
| `ALLOW_REGISTER` | `first` / `0` / `1` |
| `COOKIE_SECURE` | `1` за HTTPS |
| `TRUST_PROXY` | `1` за Caddy/Nginx |
| `CRITIC_MODE` | `always` \| `facts` \| `off` (прод: `facts`) |
| `WORKERS` | число процессов cluster (прод: `2`) |
| `CHAT_CONCURRENCY` | макс. одновременных `/api/chat` на воркер (прод: `30`) |
| `CHAT_QUEUE` | очередь ожидания слота (прод: `60`) |
| `PG_POOL_MAX` | размер пула Postgres на воркер (прод: `40`) |
| `EMBED_CONCURRENCY` | параллельные embedding-запросы (прод: `8`) |
| `MEMORY` | семантическая память pgvector |

Полный список — в `.env.example`.

## Безопасность (уже в коде)

- Регистрация по политике `ALLOW_REGISTER`
- Rate limit на auth / chat / transcribe / bootstrap
- Публичный `/api/health` только `{ ok, db }`
- Cookie `HttpOnly` + `SameSite=Lax` + опционально `Secure`
- Сессии в БД как `sha256(token)` (не plaintext)
- CSRF: проверка `Origin` на state-changing запросах
- CSP + security headers; path traversal guard для статики
- Пароли: scrypt; лимит длины на login/register (anti-DoS)
- Санитизация DB-ошибок (без connection string в ответах)
- Allowlist `chatId` / image URL / file payloads
- Abort upstream при обрыве SSE-клиента
- Кластер воркеров (`WORKERS`, `npm start` → `cluster.mjs`)
- Очередь чатов + load shedding (под пиком: без router/critic/memory)
- Лимит одновременных стримов (`CHAT_CONCURRENCY` / `CHAT_QUEUE`)
- Обрезка истории (`CHAT_HISTORY_LIMIT`)
- Логин грузит только список чатов; сообщения — при открытии
- UI ретраит 429 с backoff

```bash
npm run verify:security
```

### Пик 10–30 действий/сек

Целевой профиль: ~100–300 аккаунтов, всплеск лёгких запросов и до ~30 параллельных генераций (2 воркера × 30 слотов, с очередью).

```bash
# .env (уже выставляет ensure-env / prod overlay)
WORKERS=2
CHAT_CONCURRENCY=30
CHAT_QUEUE=60
CRITIC_MODE=facts
PG_POOL_MAX=40
EMBED_CONCURRENCY=8
```

Устойчивый поток **30 полноценных multi-agent чатов/сек** упирается в квоты OpenAI, не в Node — под пиком shedding ужимает ход до одного Main-стрима.

Проверки:

```bash
npm run verify:capacity   # admission, shedding, syntax
npm run verify:load       # живой HTTP 10–30 RPS на /api/health
npm run verify:prompt     # RAG+агенты не затирают system prompt
```

Если после смены `POSTGRES_PASSWORD` в `.env` приложение не коннектится к уже существующему volume:

```bash
docker cp scripts/sync-db-password.sh main-chat-db:/tmp/sync-db-password.sh
docker compose exec -T db sh /tmp/sync-db-password.sh
docker compose restart main-chat
```

## Структура

```
server.mjs / cluster.mjs   HTTP API + SSE / multi-worker entry
lib/                       db, auth, memory, orchestrator, admission, rate-limit
agents/                    промпты Main / Consult / Critic
ui/                        одностраничный клиент
deploy/Caddyfile           HTTPS reverse proxy
scripts/                   ensure-env, backup, verify-*, load-proof
*_report.md                отчёты по сдаче
```
