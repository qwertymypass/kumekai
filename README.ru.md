# Kumekai

[English](README.md) · **Русский**

**«Кумекай»: аналитика, которая соображает.**

Свой сервис продуктовой аналитики. Сайт присылает события, агент (Claude Code, Codex, Antigravity, OpenCode) читает их через MCP, отвечает на вопросы и сохраняет отчёты, а вы читаете их в веб-интерфейсе.

![Экран «Обзор» с демо-данными](docs/images/overview.png)

## Попробовать локально

Нужны Node.js 22 и Docker.

```
npm install
npm run db:dev      # PostgreSQL в контейнере
npm run seed        # демо-проект с вымышленными посетителями
npm run build
npm run dev         # http://localhost:4400, пароль local-development-only
```

## Переменные

| Имя | Что это |
|---|---|
| `DATABASE_URL` | PostgreSQL 15 или новее, отдельная база |
| `PUBLIC_URL` | Адрес сервиса, например `https://analytics.example.com` |
| `OWNER_PASSWORD` | Пароль для входа, от 12 символов |
| `TRUST_PROXY` | `true`, если перед сервисом стоит один прокси (Traefik, Nginx, Coolify). Без этого все посетители делят общий лимит запросов |
| `PORT` | По умолчанию 4400 |

Миграции применяются при запуске. Установка на сервер: `docker compose up -d --build` или [Coolify](docs/deploy-coolify.ru.md).

## Подключить агента

В «Настройках» создайте токен и выполните показанную команду. Подробнее: [plugin/README.ru.md](plugin/README.ru.md).

## Подключить сайт

Попросите подключённого агента: «Подключи аналитику к этому сайту». Или создайте проект в «Настройках» и вставьте фрагмент в `<head>`. После этого в браузере доступны:

```js
aa.track('lesson_done', { lesson: 'Горы' });
aa.identify('123');   // внутренний номер, не почта
aa.reset();           // при выходе
```

Регистрации и оплаты отправляйте с сервера сайта: шаблон `plugin/templates/server.ts`.

## Личные данные

IP не сохраняется, из адреса страницы остаются путь и UTM-метки. Значения, похожие на почту и телефон, не записываются. `DELETE /api/users/{id}` с секретным ключом стирает все события человека, включая визиты до входа.

## Резервная копия

```
docker compose exec db pg_dump -U analytics -Fc analytics > analytics.dump
```

## Разработка

`npm test`, `npm run typecheck`, `npm run test:e2e` (браузер ставится командой `npx playwright install chromium`).
