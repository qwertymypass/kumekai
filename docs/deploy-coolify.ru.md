# Установка Kumekai через Coolify

[English](deploy-coolify.md) · **Русский**

1. Заведите поддомен, например `analytics.example.com`, и направьте его на сервер с Coolify.
2. В проекте Coolify создайте **PostgreSQL 16** с базой `analytics`. Включите резервные копии по расписанию. Скопируйте внутренний адрес базы.
3. Создайте **Application** из репозитория, способ сборки **Dockerfile**, порт `4400`, домен `https://analytics.example.com`.
4. Добавьте переменные:
   - `DATABASE_URL`: внутренний адрес базы
   - `PUBLIC_URL`: `https://analytics.example.com`
   - `OWNER_PASSWORD`: новый пароль от 12 символов
   - `TRUST_PROXY`: `true`, перед сервисом стоит Traefik
5. Адрес проверки: `/api/health`. Предел памяти: 512 МБ.
6. После выкладки откройте сайт, войдите, создайте проект и токен агента.

Проверьте сразу: `https://analytics.example.com/a.js` открывается, а в «Настройках» фрагмент для сайта содержит ваш домен. Если там `localhost`, неверно задан `PUBLIC_URL`.
