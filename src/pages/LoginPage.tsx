import { useState, type FormEvent } from 'react';
import { ApiError, useLogin } from '../api.ts';

export function LoginPage() {
  const [password, setPassword] = useState('');
  const login = useLogin();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (password) login.mutate(password);
  };

  const error =
    login.error instanceof ApiError ? login.error.message : login.error ? "Couldn't reach the server. Try again." : null;

  return (
    <div className="login">
      <aside className="login-side">
        <div className="brand">
          <span className="brand-mark" aria-hidden>
            KJ
          </span>
          <span className="brand-name">
            Kochin Jerky
            <span className="brand-sub">Customers and sales</span>
          </span>
        </div>
        <h2>
          Every customer, every order, <em>one book.</em>
        </h2>
        <p>Kochin Jerky Company · team access</p>
      </aside>
      <main className="login-main">
        <form className="login-sheet" onSubmit={submit}>
          <h1>Sign in</h1>
          <p className="muted">Enter the team password to open the customer book.</p>
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              className="input"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          <button className="btn btn-primary" disabled={!password || login.isPending}>
            {login.isPending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </main>
    </div>
  );
}
