import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { request } from './api.js';
import type { Auth } from './api.js';
import { Organization } from './organization.js';
import { useUI } from './store.js';
import { Brand, ThemeButton, Workspace } from './workspace.js';
import './styles.css';

function AccessForm({
  change,
  synchronize,
  logout,
}: {
  change: boolean;
  synchronize: () => Promise<void>;
  logout: () => void;
}) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    setPending(true);
    setError('');
    try {
      await request('/api/auth/' + (change ? 'change-password' : 'login'), 'POST', data);
      await synchronize();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message.replaceAll('_', ' ').toLowerCase() : 'Request failed',
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <main className="access">
      <div className="access-top">
        <Brand />
        <ThemeButton />
      </div>
      <div className="access-card">
        <img src="/saturn.svg" alt="" />
        <h1>{change ? 'Choose a new password' : 'Sign in to Saturn'}</h1>
        <form onSubmit={(event) => void submit(event)}>
          {!change && (
            <label>
              Username
              <input name="username" autoComplete="username" required />
            </label>
          )}
          <label>
            {change ? 'Temporary password' : 'Password'}
            <input
              name={change ? 'currentPassword' : 'password'}
              type="password"
              autoComplete="current-password"
              required
            />
          </label>
          {change && (
            <label>
              New password
              <input
                name="newPassword"
                type="password"
                autoComplete="new-password"
                minLength={12}
                required
                placeholder="At least 12 characters"
              />
            </label>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="primary" disabled={pending}>
            {change ? 'Change password' : 'Sign in'}
          </button>
          {change && (
            <button className="secondary" type="button" onClick={logout}>
              Sign out
            </button>
          )}
        </form>
      </div>
    </main>
  );
}

function App() {
  const theme = useUI((ui) => ui.theme);
  const setPage = useUI((ui) => ui.setPage);
  const [auth, setAuth] = useState<Auth>();
  const [error, setError] = useState('');
  const synchronize = useCallback(async () => {
    try {
      const state = await request<Auth>('/api/auth/me');
      setAuth((current) => (JSON.stringify(current) === JSON.stringify(state) ? current : state));
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Gateway unavailable');
    }
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    void synchronize();
    const refresh = () => {
      void synchronize();
    };
    window.addEventListener('saturn-session', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('saturn-session', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [synchronize]);
  const logout = () => {
    void request('/api/auth/logout', 'POST', {}).then(
      () => {
        setPage('workspace');
        void synchronize();
      },
      (reason: Error) => setError(reason.message),
    );
  };
  if (!auth)
    return (
      <main className="access">
        <div className="access-top">
          <Brand />
          <ThemeButton />
        </div>
        <div className="access-card">
          <p role="status">{error || 'Connecting…'}</p>
          {error && (
            <button className="secondary" onClick={() => void synchronize()}>
              Reconnect
            </button>
          )}
        </div>
      </main>
    );
  if (auth.mode === 'org' && (!auth.authenticated || auth.member.mustChangePassword))
    return (
      <AccessForm
        key={auth.authenticated ? 'change' : 'login'}
        change={auth.authenticated}
        synchronize={synchronize}
        logout={logout}
      />
    );
  const admin = auth.mode === 'org' && auth.member.role === 'org_admin';
  const key = auth.mode === 'org' ? auth.member.id : 'owner';
  return (
    <Workspace
      key={key}
      auth={auth}
      logout={logout}
      organization={admin ? <Organization onPolicyChange={() => void synchronize()} /> : null}
    />
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing app root');
createRoot(root).render(<App />);
