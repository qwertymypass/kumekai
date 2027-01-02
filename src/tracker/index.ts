/**
 * Скрипт для сайта. Всё внутри try: любая ошибка здесь не должна быть видна сайту.
 * Собирается esbuild в dist/a.js.
 */
type Props = Record<string, string | number | boolean>;
type Event = {
  id: string;
  name: string;
  ts: number;
  visitorId: string;
  sessionId: string;
  userId?: string;
  path?: string;
  referrer?: string;
  utm?: Record<string, string>;
  props?: Props;
};
type Api = {
  q?: [string, unknown[]][];
  ready?: boolean;
  track(name: string, props?: Props): void;
  identify(userId: string): void;
  reset(): void;
};

(() => {
  const w = window as unknown as { aa?: Api };
  const d = document;
  const script = d.currentScript as HTMLScriptElement | null;
  const key = script?.dataset.key;
  if (!script || !key || w.aa?.ready) return;

  const url = new URL('/api/events', script.src).href;
  const SESSION_MS = 30 * 60_000;
  const MAX_QUEUE = 200;
  const BATCH = 20;
  // предел sendBeacon и fetch с keepalive 64 КБ на все запросы сразу
  const MAX_LEAVE_BYTES = 60_000;
  const RETRY_MS = [5_000, 15_000, 60_000];

  const safe =
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A) => {
      try {
        fn(...args);
      } catch {
        // сайт работает так, будто аналитики нет
      }
    };

  // хранилище бывает запрещено или переполнено: тогда всё живёт в памяти до закрытия страницы
  const memory: Record<string, string> = {};
  const read = (name: string): string | null => {
    try {
      return localStorage.getItem(name) ?? memory[name] ?? null;
    } catch {
      return memory[name] ?? null;
    }
  };
  const write = (name: string, value: string) => {
    memory[name] = value;
    try {
      localStorage.setItem(name, value);
    } catch {
      // место кончилось: старое значение убирается, иначе чтение вернуло бы его вместо нового
      try {
        localStorage.removeItem(name);
      } catch {
        // хранилища нет совсем
      }
    }
  };
  const readJson = <T>(name: string, fallback: T): T => {
    try {
      return (JSON.parse(read(name) ?? '') as T) ?? fallback;
    } catch {
      return fallback;
    }
  };

  // randomUUID нет на страницах без HTTPS
  const uuid = () =>
    '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
      (+c ^ (crypto.getRandomValues(new Uint8Array(1))[0]! & (15 >> (+c / 4)))).toString(16),
    );
  const isUuid = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

  const visitor = () => {
    let id = read('aa.v');
    if (!isUuid(id)) write('aa.v', (id = uuid()));
    return id;
  };
  const session = (now: number) => {
    const last = readJson<{ id?: string; at?: number }>('aa.s', {});
    const id = isUuid(last.id) && now - (last.at ?? 0) < SESSION_MS ? last.id : uuid();
    write('aa.s', JSON.stringify({ id, at: now }));
    return id;
  };

  // очередь общая у вкладок: перед каждой правкой она читается заново
  const queue = () => {
    const saved = readJson<Event[]>('aa.q', []);
    return Array.isArray(saved) ? saved : [];
  };
  const save = (events: Event[]) => write('aa.q', JSON.stringify(events.slice(-MAX_QUEUE)));

  let sending = false;
  let failures = 0;
  let timer = 0;
  const later = (ms: number) => {
    if (!timer) {
      timer = window.setTimeout(() => {
        timer = 0;
        flush();
      }, ms);
    }
  };

  const body = (events: Event[]) => JSON.stringify({ key, sentAt: Date.now(), events });
  const drop = (events: Event[]) => {
    const done = new Set(events.map((e) => e.id));
    save(queue().filter((e) => !done.has(e.id)));
  };

  const flush = safe(() => {
    const events = queue().slice(0, BATCH);
    if (sending || events.length === 0) return;
    sending = true;
    const failed = () => {
      sending = false;
      later(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]!);
    };
    // text/plain: без предварительного запроса OPTIONS
    fetch(url, {
      method: 'POST',
      body: body(events),
      headers: { 'content-type': 'text/plain' },
      credentials: 'omit',
    }).then(
      safe((response: Response) => {
        const { status } = response;
        if (!response.ok && (status === 429 || status >= 500 || status < 400)) return failed();
        // принято или отклонено насовсем: повтор ничего не изменит
        sending = false;
        failures = 0;
        drop(events);
        if (queue().length > 0) later(queue().length >= BATCH ? 0 : 5_000);
      }),
      safe(failed),
    );
  });

  /** Вкладку могут закрыть: ответа ждать некому, поэтому очередь остаётся, а повторы сервер узнаёт по id. */
  const flushNow = () => {
    let events = queue().slice(-50);
    while (events.length > 1 && new Blob([body(events)]).size > MAX_LEAVE_BYTES) {
      events = events.slice(Math.ceil(events.length / 2));
    }
    if (events.length === 0) return;
    const data = body(events);
    if (navigator.sendBeacon?.(url, new Blob([data], { type: 'text/plain' }))) return;
    fetch(url, {
      method: 'POST',
      body: data,
      headers: { 'content-type': 'text/plain' },
      credentials: 'omit',
      keepalive: true,
    }).catch(() => {});
  };

  // data-mask="/chat/:id,/shared/:id": сводит динамические сегменты к шаблону до отправки
  const stripTrail = (path: string) => (path.length > 1 ? path.replace(/\/+$/, '') : path);
  const masks = (script.dataset.mask ?? '')
    .split(',')
    .map((pattern) => stripTrail(pattern.trim()))
    .filter(Boolean)
    .map((pattern) => pattern.split('/'));
  const maskPath = (raw: string): string => {
    if (masks.length === 0) return raw;
    const parts = stripTrail(raw).split('/');
    for (const template of masks) {
      if (template.length !== parts.length) continue;
      if (template.every((segment, i) => (segment.startsWith(':') ? parts[i]!.length > 0 : segment === parts[i]))) {
        return template.join('/');
      }
    }
    return raw;
  };
  const currentPath = () => maskPath(location.pathname);

  const push = (name: string, props?: Props, extra?: Partial<Event>) => {
    const ts = Date.now();
    const events = queue();
    events.push({
      id: uuid(),
      name,
      ts,
      visitorId: visitor(),
      sessionId: session(ts),
      path: currentPath(),
      ...(props && { props }),
      ...extra,
    });
    save(events);
    if (events.length >= BATCH) flush();
    else later(5_000);
  };

  // параметры адреса дальше браузера не идут: в них бывают токены
  const origin = (): Partial<Event> => {
    const params = new URLSearchParams(location.search);
    const utm: Record<string, string> = {};
    for (const name of ['source', 'medium', 'campaign']) {
      const value = params.get(`utm_${name}`);
      if (value) utm[name] = value;
    }
    const referrer = d.referrer.split(/[?#]/)[0];
    return { ...(referrer && { referrer }), ...(Object.keys(utm).length > 0 && { utm }) };
  };

  // низ увиденного и высота в пикселях: доля считается при уходе, когда страница уже догрузилась
  let page = { path: '', view: '', seen: 0, height: 0, shown: 0, visibleSince: 0 };
  const measure = () => {
    const root = d.documentElement;
    page.height = Math.max(page.height, root.scrollHeight, d.body?.scrollHeight ?? 0);
    page.seen = Math.max(page.seen, scrollY + innerHeight);
  };
  const leave = () => {
    if (!page.view) return;
    if (page.visibleSince) page.shown += Date.now() - page.visibleSince;
    page.visibleSince = 0;
    push(
      'page_leave',
      {
        view: page.view,
        // ушли раньше первого замера: прокрутка неизвестна
        ...(page.height > 0 && { scroll: Math.min(100, Math.round((page.seen / page.height) * 100)) }),
        seconds: Math.round(page.shown / 1000),
      },
      { path: page.path },
    );
  };
  const open = (extra?: Partial<Event>) => {
    const visible = d.visibilityState === 'visible';
    page = {
      path: currentPath(),
      view: uuid(),
      seen: 0,
      height: 0,
      shown: 0,
      visibleSince: visible ? Date.now() : 0,
    };
    push('page_view', { view: page.view }, extra);
    // после перехода новая страница ещё не нарисована
    setTimeout(safe(measure), 500);
  };
  const navigated = safe(() => {
    if (currentPath() === page.path) return;
    leave();
    open();
  });
  // при закрытии приходят оба события, порядок зависит от браузера: уход считается один раз
  const hidden = safe(() => {
    if (!page.visibleSince) return;
    measure();
    leave();
    flushNow();
  });

  for (const name of ['pushState', 'replaceState'] as const) {
    const original = history[name];
    history[name] = function (this: History, ...args: Parameters<History['pushState']>) {
      original.apply(this, args);
      navigated();
    };
  }
  addEventListener('popstate', navigated);
  addEventListener('scroll', safe(measure), { passive: true });
  safe(() => {
    // содержимое догрузилось без прокрутки: высота выросла. До первого замера не вмешивается
    const grown = new ResizeObserver(safe(() => page.height && measure()));
    grown.observe(d.documentElement);
    if (d.body) grown.observe(d.body);
  })();
  d.addEventListener(
    'visibilitychange',
    safe(() => {
      if (d.visibilityState === 'hidden') hidden();
      else page.visibleSince = Date.now();
    }),
  );
  // Safari при закрытии вкладки не всегда сообщает о смене видимости
  addEventListener('pagehide', hidden);
  // страница вернулась из кеша кнопкой «Назад»
  addEventListener(
    'pageshow',
    safe((event: PageTransitionEvent) => {
      if (event.persisted) page.visibleSince = Date.now();
    }),
  );

  const api: Api = {
    ready: true,
    track: safe((name: string, props?: Props) => push(String(name), props)),
    identify: safe((userId: string) => {
      if (userId) push('identify', undefined, { userId: String(userId) });
    }),
    reset: safe(() => {
      write('aa.v', uuid());
      write('aa.s', '');
    }),
  };
  const early = w.aa?.q ?? [];
  w.aa = api;
  safe(() => open(origin()))();
  for (const [name, args] of early) {
    if (name === 'track' || name === 'identify' || name === 'reset') {
      (api[name] as (...args: unknown[]) => void)(...args);
    }
  }
})();
