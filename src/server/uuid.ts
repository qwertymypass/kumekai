const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Проверка до запроса: на неверный UUID PostgreSQL отвечает ошибкой, а не пустым ответом. */
export const isUuid = (value: string) => UUID.test(value);
