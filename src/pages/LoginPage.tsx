import { useState, type FormEvent } from 'react';
import { Sprout } from 'lucide-react';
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
      <form className="login-sheet" onSubmit={submit}>
        <span className="brand-mark" aria-hidden>
          <Sprout size={18} />
        </span>
        <h1>Sign in to CRM</h1>
        <p className="muted">Enter the team password.</p>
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
    </div>
  );
}
