/**
 * Вызовы аналитики в браузере. Сниппет с window.aa ставится в <head> сайта,
 * без него функции ничего не делают.
 */
type Props = Record<string, string | number | boolean>;
type Analytics = {
  track(name: string, props?: Props): void;
  identify(userId: string): void;
  reset(): void;
};

const analytics = (): Analytics | undefined =>
  typeof window === 'undefined' ? undefined : (window as unknown as { aa?: Analytics }).aa;

/** Имя латиницей: lesson_done. Личные данные в props не передавать. */
export const track = (name: string, props?: Props) => analytics()?.track(name, props);
/** После входа и регистрации. Только внутренний номер, не почта. */
export const identifyUser = (userId: string) => analytics()?.identify(userId);
/** При выходе из аккаунта. */
export const resetAnalytics = () => analytics()?.reset();
