import { useEffect, useState } from 'react';
import { api, type Loaded, type Token } from '../api.js';
import { Copy } from '../parts.js';
import { t } from '../strings.js';

const s = t.connect;
const POLL_MS = 3000;
type Command = { code: string; command: string; npx: string; quick: string };

/** Одна команда для всех агентов на компьютере. Показывает, кто подключился. */
export function Connect({ tokens }: { tokens: Loaded<Token[]> }) {
  const [shown, setShown] = useState<(Command & { known: Set<string> }) | null>(null);
  const [error, setError] = useState('');
  const again = tokens.reload;
  useEffect(() => {
    if (!shown) return;
    const timer = setInterval(() => document.hidden || again(), POLL_MS);
    return () => clearInterval(timer);
  }, [shown, again]);

  const joined = shown ? (tokens.data ?? []).filter((token) => !shown.known.has(token.id) && !token.revokedAt) : [];
  return (
    <div className="connect">
      {shown && (
        <>
          <p>{s.run}</p>
          <Copy text={shown.command} />
          <p>{s.code}</p>
          <Copy text={shown.code} />
          <p className="mut">{s.help}</p>
          <details>
            <summary>{s.more}</summary>
            <p>{s.windows}</p>
            <Copy text={shown.npx} />
            <p>{s.quick}</p>
            <Copy text={shown.quick} />
            <p className="mut">{s.only}</p>
          </details>
          <p role="status">{joined.length > 0 ? s.done(joined.map((token) => token.name).join(', ')) : s.waiting}</p>
        </>
      )}
      <button
        className={shown ? 'btn' : 'btn main'}
        onClick={() =>
          api<Command>('/connect', 'POST').then(
            (command) => {
              setError('');
              setShown({ ...command, known: new Set(tokens.data?.map((token) => token.id)) });
            },
            (e: Error) => setError(e.message),
          )
        }
      >
        {shown ? s.again : s.get}
      </button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
