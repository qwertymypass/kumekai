export type Theme = 'dark' | 'light';
const KEY = 'aa.theme';

export function theme(): Theme {
  try {
    return localStorage.getItem(KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function setTheme(value: Theme) {
  document.documentElement.dataset.theme = value;
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // тема останется до закрытия страницы
  }
}
