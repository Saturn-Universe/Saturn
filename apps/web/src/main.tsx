import { useLocale } from './locale.js';
import { useCallback, useEffect, useState, useRef } from 'react';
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
  const { t, language, change: choose } = useLocale();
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
        <button className="secondary" onClick={() => choose(language === 'en' ? 'zh-CN' : 'en')}>
          {language === 'en' ? '中文' : 'English'}
        </button>
        <ThemeButton />
      </div>
      <div className="access-card">
        <img src="/saturn-universe.png" alt="" />
        <h1>{change ? t('Choose a new password', '设置新密码') : t('Sign in to Saturn', '登录 Saturn')}</h1>
        <form onSubmit={(event) => void submit(event)}>
          {!change && (
            <label>
              {t('Username', '用户名')}
              <input name="username" autoComplete="username" required />
            </label>
          )}
          <label>
            {change ? t('Temporary password', '临时密码') : t('Password', '密码')}
            <input
              name={change ? 'currentPassword' : 'password'}
              type="password"
              autoComplete="current-password"
              required
            />
          </label>
          {change && (
            <label>
              {t('New password', '新密码')}
              <input
                name="newPassword"
                type="password"
                autoComplete="new-password"
                minLength={12}
                required
                placeholder={t('At least 12 characters', '至少 12 个字符')}
              />
            </label>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="primary" disabled={pending}>
            {change ? t('Change password', '修改密码') : t('Sign in', '登录')}
          </button>
          {change && (
            <button className="secondary" type="button" onClick={logout}>
              {t('Sign out', '退出登录')}
            </button>
          )}
        </form>
      </div>
    </main>
  );
}

function App() {
  const { t, language, change: choose } = useLocale();
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);
  const theme = useUI((ui) => ui.theme);
  const setPage = useUI((ui) => ui.setPage);
  const [auth, setAuth] = useState<Auth>();
  const [error, setError] = useState('');
  // A slower response from an earlier focus event must not restore an old role.
  const sequence = useRef(0);
  const synchronize = useCallback(async () => {
    const ticket = ++sequence.current;
    try {
      const state = await request<Auth>('/api/auth/me');
      if (ticket !== sequence.current) return;
      if (state.mode === 'local' || !state.authenticated) {
        if (useUI.getState().page === 'organization') setPage('workspace');
      }
      setAuth((current) => (JSON.stringify(current) === JSON.stringify(state) ? current : state));
      setError('');
    } catch (reason) {
      if (ticket === sequence.current)
        setError(reason instanceof Error ? reason.message : 'Gateway unavailable');
    }
  }, [setPage]);
  useEffect(() => {
    // Provider changes and accounts without a workspace may have no socket notification.
    if (auth?.mode !== 'org' || !auth.authenticated) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void synchronize();
    }, 30000);
    return () => clearInterval(timer);
  }, [auth, synchronize]);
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
  if (!auth || (auth.mode === 'local' && !auth.authenticated))
    return (
      <main className="access">
        <div className="access-top">
          <Brand />
          <button className="secondary" onClick={() => choose(language === 'en' ? 'zh-CN' : 'en')}>
            {language === 'en' ? '中文' : 'English'}
          </button>
          <ThemeButton />
        </div>
        <div className="access-card">
          {auth ? (
            <>
              <h1>{t('Sign in to Saturn', '请重新登录 Saturn')}</h1>
              <p>
                {t(
                  'This browser has no active local session. Run this command in your project folder to open a signed-in tab.',
                  '当前浏览器没有有效的本地登录。在项目目录运行以下命令，即可打开已登录的页面。',
                )}
              </p>
              <code>saturn web --open{location.port ? ' --port ' + location.port : ''}</code>
              {error && <p role="alert">{error}</p>}
            </>
          ) : (
            <p role="status">{error || t('Connecting…', '连接中…')}</p>
          )}
          {(error || auth) && (
            <button className="secondary" onClick={() => void synchronize()}>
              {t('Reconnect', '重新连接')}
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
  const member = auth.mode === 'org' ? auth.member : undefined;
  // Rebuild scoped state when grants change, including the open project and dialogs.
  const key = member
    ? JSON.stringify([
        member.id,
        member.role,
        member.allowedWorkspaces,
        member.allowedModes,
        member.allowCustomProvider,
      ])
    : 'owner';
  return (
    <Workspace
      key={key}
      auth={auth}
      logout={logout}
      organization={(providers) =>
        member ? (
          <Organization
            identity={member}
            key={String(providers)}
            providersFirst={providers}
            onPolicyChange={() => void synchronize()}
          />
        ) : null
      }
    />
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing app root');
createRoot(root).render(<App />);
