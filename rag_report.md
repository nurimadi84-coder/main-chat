# Отчёт по работе RAG (долговременная семантическая память)

**Проект:** `main-chat`  
**Дата:** 26 ноября 2026  
**Стек:** PostgreSQL + **pgvector**, embeddings `text-embedding-3-small` (1536 dims)  
**Роль в продукте:** не классический document-RAG по PDF/вики, а **семантический recall по истории чатов и профилю пользователя**, встроенный в оркестрацию агентов.

---

## 1. Что именно является «RAG» в этом проекте

| Компонент | Реализация |
|-----------|------------|
| Хранилище векторов | таблица `memory_chunks` в Postgres (`vector(1536)`), индекс **HNSW** (`vector_cosine_ops`) |
| Эмбеддинги | OpenAI Embeddings API, модель `text-embedding-3-small` |
| Что индексируется | сообщения чатов (user/assistant) + поле профиля `about` |
| Retrieval | cosine distance (`<=>`), top-K, порог `MEMORY_MIN_SCORE` |
| Augmentation | найденные фрагменты + профиль дописываются в **system prompt Main** (и передаются Critic) |

Конфиг: `MEMORY=1`, `MEMORY_TOP_K=6`, `MEMORY_MIN_SCORE=0.32` (см. `.env.example`).

Код: `lib/memory.mjs`, схема в `lib/db.mjs`, вызов в `server.mjs` → `chat()`.

---

## 2. Как система ищет данные

### 2.1. Индексация (ingest)

1. При сохранении/импорте чата (`PUT /api/chats/:id`, import) вызывается `indexChatMessagesBackground`.
2. Текст сообщения клипится, короткие/бинарные куски отбрасываются.
3. Считается `content_hash` (SHA-256) — **инкрементальный индекс**: уже заэмбедженные тексты не пересчитываются.
4. Вектор пишется в `memory_chunks` вместе с `user_id`, `chat_id`, `role`, `source` (`message` | `profile`).
5. При старте сервера работает **backfill**: чаты без чанков доиндексируются из БД автоматически.
6. При обновлении профиля `about` индексируется отдельным chunk (`source=profile`, `chat_id=NULL`).

### 2.2. Поиск (retrieve)

На каждый запрос авторизованного пользователя перед ответом Main:

1. Берётся последний текст пользователя.
2. Он эмбеддится тем же embedding-моделом.
3. SQL: ближайшие векторы по cosine для этого `user_id`.
4. Текущий чат **исключается** (`excludeChatId`), чтобы не дублировать уже видимый диалог; profile-chunk остаётся доступным.
5. Отбрасываются хиты ниже `MEMORY_MIN_SCORE`.
6. До `MEMORY_TOP_K` фрагментов форматируются в блок **Long-term memory** и добавляются в system prompt.

Формула score в выдаче: `1 - (embedding <=> query_vector)` (cosine similarity).

---

## 3. Как RAG взаимодействует с агентами в оркестрации

Полный порядок на одном ходе:

```
1. User profile (trusted)     → systemContent
2. Memory recall (pgvector) → systemContent   ← RAG
3. Router                   → нужен ли Consult?
4. Internet Consult (web)   → brief append     (не затирает память)
5. Critic                   ← получает memoryBrief + userProfile + consultBrief
6. Main                     → стримит ответ пользователю
```

### Роли относительно RAG

| Агент | Связь с RAG |
|-------|-------------|
| **Memory / pgvector** | Retrieval + запись в prompt |
| **Main** | Использует память как контекст; не должен выдумывать «воспоминания» вне блока |
| **Internet Consult** | За внешние live-факты; **не заменяет** память. После фикса Consult **дописывает** brief к уже собранному prompt (профиль+память сохраняются) |
| **Critic** | Видит memory snippets и профиль; ловит выдуманные *личные* факты, которых нет в RAG/профиле |

Инструкции Main: `agents/main.md` (секция User profile & long-term memory).  
Инструкции Critic: `agents/critic.md`.

### SSE-фазы (доказательство порядка в UI)

`memory` → `memory_done` → `routing` → `consult*` → `critic*` → `main` → `done` (с полем `memoryHits`).

---

## 4. Результаты тестов (доказательства)

### 4.1. Живое состояние системы

`GET /api/health` (снимок на момент отчёта):

```json
{
  "orchestration": true,
  "features": { "memory": true, "orchestration": true, "postgres": true },
  "memory": {
    "configured": true,
    "enabled": true,
    "embeddingModel": "text-embedding-3-small",
    "dims": 1536,
    "chunks": 8,
    "profile_chunks": 1,
    "chats": 2
  }
}
```

Postgres:

| chunks | profile_chunks | chats |
|--------|----------------|-------|
| 8      | 1              | 2     |

Схема: `memory_chunks` с колонками `embedding vector(1536)`, `content_hash`, `source`; индекс `memory_chunks_embedding_hnsw`.

Лог старта: backfill успешно поднял историю —  
`[memory] backfill done: chats=3, new_chunks=7`.

### 4.2. Интеграционный тест retrieval

Сценарий (прогон внутри контейнера):

1. В чат A положили текст про изучение **Rust** для CLI.  
2. В чат B — про готовку рамена.  
3. Запрос: *«Какой язык программирования я учу для CLI?»* с `excludeChatId = B`.

**Результат:**

| Метрика | Значение |
|---------|----------|
| Первый хит | текст про Rust |
| score | **0.677** |
| Второй хит | ответ ассистента про Rust/CLI, score **0.49** |
| Exclude текущего чата A | Rust-хиты из A не возвращаются |
| Повторная индексация тех же сообщений | `indexed: 0`, `skipped: 2` (hash-skip) |
| CASCADE при удалении чата | чанки чата удаляются (`leftover: 0`) |
| Profile index | `indexed: 1` |

### 4.3. Тест состава prompt (оркестрация + RAG)

Скрипт `_verify_prompt_compose.mjs`:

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

`exit code: 0`

Смысл:
- правильная цепочка оставляет в system prompt **и профиль, и память, и Consult, и Critic**;
- старый баг (`withConsultBrief(mainPrompt, …)`) в демо действительно затирал память — в текущем коде заменён на `withConsultBrief(systemContent, …)`.

### 4.4. Негативные / граничные режимы

| Условие | Поведение |
|---------|-----------|
| `MEMORY=0` | поиск и индекс no-op |
| нет сессии / не залогинен | recall не выполняется |
| ошибка embeddings | фаза `memory_failed`, чат продолжается без памяти |
| Consult упал | память и профиль остаются в prompt |
| Critic упал | Main отвечает с памятью, без ревью |

---

## 5. Вывод

RAG-подсистема в `main-chat` — это **pgvector-память по чатам**, встроенная в мультиагентную оркестрацию:

1. **Ищет** релевантные прошлые фрагменты семантически (cosine + HNSW).  
2. **Усиливает** Main (и информирует Critic) до генерации ответа.  
3. **Не конфликтует** с Internet Consult: веб — для live-фактов, память — для личного контекста.  
4. Подтверждена живым health, схемой БД, backfill-логом, интеграционным поиском (Rust, score ≈ 0.68) и unit-тестом состава prompt (`ok: true`).

Файлы для проверки: `lib/memory.mjs`, `lib/db.mjs`, `server.mjs`, `_verify_prompt_compose.mjs`, `docker-compose.yml` (`pgvector/pgvector:pg16`).
