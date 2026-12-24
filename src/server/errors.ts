/** Ошибка, текст которой можно показать агенту или человеку. Остальные тексты наружу не идут. */
export class UserError extends Error {
  override name: string = 'UserError';
}
