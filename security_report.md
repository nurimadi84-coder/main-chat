# Отчёт по безопасности (базовый уровень)

**Проект:** `main-chat`  
**Дата:** 27 ноября 2026  
**Уровень:** базовый (защита ключей, авторизация, БД, типовые уязвимости)  
**Команда проверки:** `npm run verify:security`

---

## 1. Цель проверки

Убедиться, что система на базовом уровне:

- не светит секреты (API-ключ, пароль БД, сессии);
- корректно аутентифицирует пользователей;
- не допускает чужой доступ к чужим чатам;
- закрывает типовые дыры: CSRF, path traversal, XSS-векторы на уровне сервера/заголовков, DoS через длинный пароль, утечки в ошибках.

---

## 2. Что уже было в порядке до аудита

| Область | Состояние |
|---------|-----------|
| Секреты в git | `.env` в `.gitignore` / `.dockerignore`; Dockerfile не копирует `.env` |
| Пароли аккаунтов | scrypt + salt, сравнение через `timingSafeEqual` |
| Cookie сессии | `HttpOnly`, `SameSite=Lax`, опционально `Secure` |
| Регистрация | политика `ALLOW_REGISTER=first` (после первого аккаунта закрыта) |
| Rate limit | auth / chat / transcribe |
| IDOR чатов | `upsert` / `get` / `delete` только при `user_id` владельца |
| Health | публичный ответ только `{ ok, db }` без ключей и моделей |
| SQL | параметризованные запросы (`$1…`), без склейки user input в SQL |

---

## 3. Найденные дыры и как закрыты

| # | Риск | Было | Стало |
|---|------|------|-------|
| 1 | Утечка сессий при компрометации БД | Токен cookie хранился в `sessions.token` **plaintext** | В БД только `sha256(token)`; cookie несёт сырой токен |
| 2 | Path traversal статики | `startsWith(ui)` без `resolve`/`sep` | `resolve(UI_ROOT, …)` + проверка с разделителем пути |
| 3 | CSRF на cookie-auth | Не проверялся `Origin` | `enforceSameOrigin` на login/register/logout/profile/chat/transcribe/import/PUT/DELETE |
| 4 | Нет CSP | Только базовые security headers | `Content-Security-Policy` (frame-ancestors none, default-src self, …) |
| 5 | CPU DoS через login | Длинный пароль уходил в scrypt без лимита | `clampPasswordInput`, max **200** символов |
| 6 | Утечка connection string в ошибках | `dbHealth` / admin могли отдать текст драйвера | `sanitizeDbError`; admin отдаёт только `{ ok, configured }` |
| 7 | SQL injection в sync пароля БД | `PASSWORD '${POSTGRES_PASSWORD}'` | psql `-v pw=…` и `PASSWORD :'pw'` |
| 8 | Слабая валидация вложений / id | Любые `image_url`, произвольные chat id | Allowlist URL (`http/https`/`data:image…`), `validateChatId`, лимиты размера |
| 9 | `.env.*` мог попасть в git | Игнорировался только `.env` | `.env.*` + `!.env.example`, `*.pem` / `*.key` |

**Побочный эффект фикса сессий:** после деплоя пользователи должны **войти заново** (legacy plaintext-сессии удаляются при `initDb`).

---

## 4. Карта защиты по слоям

### 4.1. Ключи и секреты

- `AI_API_KEY`, `POSTGRES_PASSWORD` — только в `.env` / Docker env, не в ответах API.
- `.env` не попадает в Docker image (`.dockerignore`).
- В логах и `/api/health` ключ не печатается.
- Ошибки Postgres чистятся от `postgres://…` и `password=…`.

### 4.2. Авторизация

- Регистрация / логин: rate limit 30 / 15 мин на IP.
- Пароль: scrypt (N=16384, r=8, p=1), длина 8…200.
- Сессия: 32 байта random → cookie; в БД hash.
- Logout удаляет hash-сессию и чистит cookie.
- Мутирующие запросы: проверка `Origin` ≈ `Host` (или `X-Forwarded-Host` при `TRUST_PROXY=1`).

### 4.3. Данные и БД

- Чаты/сообщения привязаны к `user_id`.
- `chatId`: только `[A-Za-z0-9_.:-]`, длина ≤ 80.
- Import: максимум 100 чатов, сообщения в upsert обрезаются до 500.
- Memory chunks каскадом удаляются с чатом (`ON DELETE CASCADE`).

### 4.4. HTTP / UI

- Security headers: nosniff, DENY frame, referrer no-referrer, COOP, CSP, HSTS при `COOKIE_SECURE=1`.
- Статика только из `ui/` после нормализации пути.
- UI: user-текст через `textContent`; ответы ассистента — markdown после `escapeHtml` + `safeHttpUrl` (только http/https).

---

## 5. Доказательства (прогоны)

### 5.1. Автоматические проверки

```text
npm run verify:security
→ ALL_PASS (9 checks)
```

Покрыто: hash сессий, лимит пароля, allowlist chatId, redaction DB errors, CSP/CSRF/path wiring в `server.mjs`, безопасный sync-пароля, gitignore/dockerignore, отсутствие `COPY .env` в Dockerfile.

### 5.2. Живой smoke на поднятом Docker

| Проверка | Результат |
|----------|-----------|
| `GET /api/health` | `{"ok":true,"db":{"ok":true,"configured":true}}` + заголовок CSP |
| Path `%2e%2e` | **403** |
| `POST /api/auth/login` с `Origin: https://evil.example` | **403** `csrf_rejected` |
| Login с паролем 250 символов | **400** «Пароль слишком длинный» |

---

## 6. Остаточные риски (осознанно, вне «базового»)

| Риск | Комментарий |
|------|-------------|
| `'unsafe-inline'` в CSP для script/style | Нужен однофайловому UI (`ui/index.html`) |
| Rate limit per-process | При `WORKERS=2` эффективный лимит ≈ ×2; для 100–300 юзеров приемлемо |
| `TRUST_PROXY=1` | Включать **только** за реальным reverse proxy (Caddy/Nginx) |
| Секреты на диске хоста | `.env` mode 600; не коммитить; бэкапы БД (`*.sql.gz`) тоже в gitignore |

---

## 7. Вывод

Базовый контур безопасности **проверен и усилен**: секреты не торчат наружу, сессии хэшируются, CSRF/path traversal/DoS по паролю закрыты, ошибки БД санитизируются. Система готова к выкладке за reverse proxy с `COOKIE_SECURE=1` и `TRUST_PROXY=1` (см. `docker-compose.prod.yml` + `deploy/Caddyfile`).

Повторная проверка: `npm run verify:security`.
