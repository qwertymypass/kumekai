/** Ставится на сайт до загрузки /a.js: вызовы до неё копятся и не теряются. */
export const SITE_STUB =
  'window.aa=window.aa||{q:[],track(...a){this.q.push(["track",a])},identify(...a){this.q.push(["identify",a])},reset(){this.q.push(["reset",[]])}};';

/** Фрагмент для <head> сайта. */
export const siteSnippet = (host: string, publicKey: string) =>
  `<script>${SITE_STUB}</script>\n<script defer src="${host}/a.js" data-key="${publicKey}"></script>`;
