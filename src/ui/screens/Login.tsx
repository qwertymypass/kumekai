import { useState } from 'react';
import { api } from '../api.js';
import { t } from '../strings.js';

export function Login({ onDone }: { onDone(): void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="login"
      onSubmit={(event) => {
        event.preventDefault();
        const password = new FormData(event.currentTarget).get('password');
        setBusy(true);
        api('/login', 'POST', { password }).then(onDone, (e: Error) => {
          setError(e.message);
          setBusy(false);
        });
      }}
    >
      <h1>{t.app}</h1>
      <label>
        {t.login.password}
        <input name="password" type="password" autoComplete="current-password" autoFocus required />
      </label>
      {error && <p role="alert">{error}</p>}
      <button className="btn main" disabled={busy}>
        {t.login.submit}
      </button>
    </form>
  );
}
