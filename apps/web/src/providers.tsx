import { EditorDialog } from './editor-dialog.js';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { request, RequestError } from './api.js';
import type { Identity } from './api.js';
import { SearchSelect } from './controls.js';
import { useLocale } from './locale.js';
import './providers.css';

const endpoint = '/api/local/providers';
const protocols = [
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'openai-chat', label: 'OpenAI Chat Completions' },
  { value: 'anthropic', label: 'Anthropic Messages' },
  { value: 'gemini', label: 'Gemini' },
];

type Provider = {
  id: string;
  models: string[];
  baseURL: string;
  configured: boolean;
  protocol: string;
  defaultModel?: string;
};
interface Props {
  member: Identity | undefined;
  root: string;
  onAdmin: () => void;
  onRefresh: () => void;
}

export function ProviderManager({ member, root, onAdmin, onRefresh }: Props) {
  const { t } = useLocale();
  if (member) {
    return (
      <section className="provider-manager">
        <div className="pm-head">
          <h3>
            {t('Assigned providers', '可用模型服务')}
            <span className="pm-count">{member.providers?.length ?? 0}</span>
          </h3>
          {(member.role === 'org_admin' || (member.role === 'member' && member.allowCustomProvider)) && (
            <button type="button" className="secondary" onClick={onAdmin}>
              {member.role === 'org_admin'
                ? t('Manage in organization', '前往组织管理')
                : t('My providers', '我的模型服务')}
            </button>
          )}
        </div>
        {!member.providers?.length && (
          <p className="pm-meta">
            {t('No providers assigned. Contact your administrator.', '暂未分配模型服务，请联系组织管理员。')}
          </p>
        )}
        {member.providers?.map((p) => (
          <div className="pm-row" key={p.id}>
            <div className="pm-main">
              <strong>{p.label}</strong>
              <p className="pm-meta">{p.modelId}</p>
            </div>
          </div>
        ))}
      </section>
    );
  }
  return <LocalProviders key={root} onRefresh={onRefresh} />;
}

type Change = { mode: 'add' } | { mode: 'edit' | 'delete'; provider: Provider };
type Applied = {
  workspaces: Array<{
    root: string;
    state: 'applied' | 'unavailable' | 'restart' | 'failed';
    generation?: number;
  }>;
};
function LocalProviders({ onRefresh }: Pick<Props, 'onRefresh'>) {
  const { t } = useLocale();
  const [providers, setProviders] = useState<Provider[]>();
  const [change, setChange] = useState<Change>();
  const [failed, setFailed] = useState(false);
  const [revision, reload] = useState(0);
  const [result, setResult] = useState<Applied>();
  const [retrying, setRetrying] = useState(false);
  const [retryFailed, setRetryFailed] = useState(false);
  async function retry() {
    setRetrying(true);
    setRetryFailed(false);
    try {
      const applied = await request<Applied>(endpoint + '/reload', 'POST', {});
      setResult(applied);
      onRefresh();
    } catch {
      setRetryFailed(true);
    } finally {
      setRetrying(false);
    }
  }
  const addButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let current = true;
    setFailed(false);
    setProviders(undefined);
    void request<{ providers: Provider[] }>(endpoint).then(
      (result) => {
        if (current) setProviders(result.providers);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [revision]);

  function finish(saved?: Applied) {
    if (saved) {
      setResult(saved);
      setRetryFailed(false);
      reload((n) => n + 1);
      onRefresh();
    }
    setChange(undefined);
    if (saved) requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }));
  }
  return (
    <section className="provider-manager">
      <div className="pm-head">
        <h3>
          {t('Local providers', '本地模型服务')}
          {providers && <span className="pm-count">{providers.length}</span>}
        </h3>
        <button
          type="button"
          className="primary"
          ref={addButton}
          disabled={!providers}
          onClick={() => setChange({ mode: 'add' })}
        >
          <span aria-hidden="true">＋ </span>
          {t('Add provider', '添加服务')}
        </button>
      </div>
      {change && <ProviderForm change={change} finish={finish} />}
      {result && (
        <div className="pm-surface pm-notice" role="status">
          <strong>{t('Provider settings saved', '模型服务配置已保存')}</strong>
          {result.workspaces.map((w) => (
            <div className="pm-row" key={w.root}>
              <span className="pm-main" title={w.root}>
                {w.root}
              </span>
              <span className={w.state === 'applied' ? 'pm-tag' : 'pm-meta'}>
                {w.state === 'applied'
                  ? t('Applied for new runs', '已应用至新任务')
                  : w.state === 'failed'
                    ? t('Reload failed · previous settings retained', '加载失败，已保留上次配置')
                    : w.state === 'restart'
                      ? t('Older Host · restart required', '旧版 Host 需要重启')
                      : t('Host unavailable', 'Host 暂不可用')}
              </span>
            </div>
          ))}
          {retryFailed && <p role="alert">{t('Could not refresh status', '刷新状态失败')}</p>}
          {result.workspaces.some((w) => w.state !== 'applied') && (
            <button type="button" className="secondary" disabled={retrying} onClick={() => void retry()}>
              {retrying ? t('Applying…', '正在应用…') : t('Retry without saving again', '重试应用')}
            </button>
          )}
        </div>
      )}
      {failed ? (
        <div className="pm-row">
          <p className="pm-main" role="alert">
            {t('Could not load your providers.', '无法加载模型服务。')}
          </p>
          <button type="button" className="secondary" onClick={() => reload((n) => n + 1)}>
            {t('Retry', '重试')}
          </button>
        </div>
      ) : !providers ? (
        <p role="status" className="pm-meta">
          {t('Loading providers…', '正在加载模型服务…')}
        </p>
      ) : !providers.length ? (
        <p className="pm-surface pm-meta">
          {t(
            'Add your first provider with its API endpoint and model ID.',
            '添加第一个服务，填写接口地址和模型 ID 即可开始配置。',
          )}
        </p>
      ) : (
        providers.map((p) => (
          <div key={p.id} className="pm-row">
            <span aria-hidden="true" className="pm-icon">
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.65"
              >
                <rect x="3" y="4" width="18" height="7" rx="2" />
                <rect x="3" y="13" width="18" height="7" rx="2" />
                <path d="M6 7.5h2M6 16.5h2" />
              </svg>
            </span>
            <div className="pm-main">
              <strong>{p.id}</strong>
              {!p.configured && <span className="pm-tag">{t('Check configuration', '待检查配置')}</span>}
              <p className="pm-meta">
                {protocols.find((o) => o.value === p.protocol)?.label ?? p.protocol} ·{' '}
                {p.models.length > 3
                  ? p.models.slice(0, 3).join(', ') + ' +' + (p.models.length - 3)
                  : p.models.join(', ')}
              </p>
            </div>
            <div className="pm-actions">
              <button
                type="button"
                className="secondary"
                onClick={() => setChange({ mode: 'edit', provider: p })}
              >
                {t('Edit', '编辑')}
              </button>
              <button
                type="button"
                className="pm-danger"
                onClick={() => setChange({ mode: 'delete', provider: p })}
              >
                {t('Delete', '删除')}
              </button>
            </div>
          </div>
        ))
      )}
    </section>
  );
}

function ProviderForm({ change, finish }: { change: Change; finish: (saved?: Applied) => void }) {
  const { t } = useLocale();
  const existing = change.mode === 'add' ? undefined : change.provider;
  const removing = change.mode === 'delete';
  const [deactivate, setDeactivate] = useState(false);
  const [modelList, setModelList] = useState(existing?.models.join('\n') ?? '');
  const [defaultModel, setDefaultModel] = useState('');
  const [protocol, setProtocol] = useState(existing?.protocol ?? 'openai-responses');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const secret = useRef<HTMLInputElement>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError('');
    const target = existing ? endpoint + '/' + encodeURIComponent(existing.id) : endpoint;
    let payload: object | undefined;
    if (!removing) {
      const data = new FormData(event.currentTarget);
      const id = String(data.get('id')).trim();
      const baseURL = String(data.get('baseURL')).trim();
      const models = [
        ...new Set(
          String(data.get('models'))
            .split(/[,，\n]/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ];
      const apiKey = secret.current?.value.trim() ?? '';
      if (!/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/.test(id))
        return setError(
          t(
            'Use letters or numbers separated by single hyphens or underscores.',
            '服务 ID 仅支持英文字母和数字，分隔符可用单个连字符或下划线。',
          ),
        );
      if (!models.length || models.some((m) => m.length > 200))
        return setError(
          t(
            'Enter at least one model ID, up to 200 characters each.',
            '至少填写一个模型 ID，每个不超过 200 个字符。',
          ),
        );
      const url = URL.parse(baseURL);
      const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (
        !url ||
        url.username ||
        url.password ||
        /[?#]/.test(baseURL) ||
        !(url.protocol === 'https:' || (local && url.protocol === 'http:'))
      )
        return setError(
          t(
            'Use HTTPS or local HTTP without credentials, query parameters or fragments.',
            '请使用 HTTPS 或本机 HTTP 地址，不含账户、密码、查询参数或片段。',
          ),
        );
      if (!local && !apiKey)
        return setError(t('An API key is required for a remote provider.', '远程服务需要填写 API Key。'));
      payload = {
        ...(!existing ? { id } : {}),
        baseURL,
        protocol,
        models,
        apiKey,
        ...(defaultModel && models.includes(defaultModel) ? { defaultModel } : {}),
      };
    }
    setBusy(true);
    try {
      const result = await request<Applied>(
        target + (removing && deactivate ? '?deactivate=confirm' : ''),
        removing ? 'DELETE' : existing ? 'PUT' : 'POST',
        payload,
      );
      finish(result);
    } catch (e) {
      const code = e instanceof RequestError ? e.code : '';
      setError(
        code === 'INVALID_PROVIDER'
          ? t('Check the endpoint, models and API key.', '请检查接口地址、模型列表及 API Key。')
          : code === 'PROVIDER_CONFLICT'
            ? t(
                'Provider conflict. Check the ID or refresh your settings.',
                '服务配置冲突，请检查 ID 或重新打开设置。',
              )
            : code === 'PROVIDER_CONFIG_ERROR'
              ? t(
                  'Check the local provider configuration and file permissions.',
                  '请检查本地服务配置及文件权限。',
                )
              : code === 'FORBIDDEN'
                ? t('You cannot change these providers.', '当前身份无权更改这些服务。')
                : t('Could not save the change. Please try again.', '操作失败，请稍后重试。'),
      );
    } finally {
      if (secret.current) secret.current.value = '';
      setBusy(false);
    }
  }

  const title = removing
    ? t('Delete provider', '删除服务')
    : existing
      ? t('Edit provider', '编辑服务')
      : t('Add provider', '添加服务');
  return (
    <EditorDialog title={title} busy={busy} close={() => finish()}>
      <div className="provider-manager">
        <form className="pm-surface" onSubmit={submit} aria-label={title}>
          {removing ? (
            <p className="pm-meta">
              {t(
                'Remove this service and its model choices from local settings?',
                '确定从本地设置中移除此服务及其所有模型选项吗？',
              )}{' '}
              <strong>{existing?.id}</strong>
              <label className="pm-stop">
                <input
                  type="checkbox"
                  checked={deactivate}
                  onChange={(e) => setDeactivate(e.target.checked)}
                  disabled={busy}
                />
                {t(
                  'Also cancel active runs using this provider across workspaces',
                  '同时取消各工作区正在使用此服务的任务',
                )}
              </label>
            </p>
          ) : (
            <fieldset className="pm-fields" disabled={busy}>
              <label className="pm-half">
                {t('Provider ID', '服务 ID')}
                <input
                  required
                  readOnly={!!existing}
                  name="id"
                  defaultValue={existing?.id}
                  placeholder="local"
                  spellCheck={false}
                  maxLength={197}
                />
              </label>
              <div className="sc-field pm-half">
                {t('Protocol', '接口协议')}
                <SearchSelect
                  disabled={busy}
                  label={t('Protocol', '接口协议')}
                  options={protocols}
                  value={protocol}
                  onChange={setProtocol}
                />
              </div>
              <label>
                {t('Base URL', '接口地址')}
                <input
                  name="baseURL"
                  type="url"
                  placeholder="http://localhost:11434/v1"
                  required
                  defaultValue={existing?.baseURL}
                  spellCheck={false}
                />
              </label>
              <label>
                {t('Model IDs', '模型 ID')}
                <textarea
                  name="models"
                  required
                  rows={2}
                  value={modelList}
                  onChange={(e) => {
                    setModelList(e.target.value);
                    setDefaultModel('');
                  }}
                  placeholder={t('One per line or separated by commas', '每行一个，也可以用逗号分隔')}
                  spellCheck={false}
                />
              </label>
              <SearchSelect
                label={t('Host default', 'Host 默认模型')}
                options={[
                  { value: '', label: t('Keep current default when available', '优先沿用当前默认模型') },
                  ...Array.from(
                    new Set(
                      modelList
                        .split(/[,，\n]/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                    ),
                    (value) => ({ value, label: value }),
                  ),
                ]}
                value={defaultModel}
                onChange={setDefaultModel}
              />
              <label>
                API Key
                <input
                  type="password"
                  ref={secret}
                  name="apiKey"
                  autoComplete="new-password"
                  spellCheck={false}
                  placeholder={
                    existing
                      ? t('Re-enter key to save', '保存时重新填写密钥')
                      : t('Enter API key', '输入密钥')
                  }
                />
                <small>
                  {t(
                    'Leave blank only for a local service without authentication. Saved keys are never displayed.',
                    '仅使用免认证的本机服务时可留空。已保存的密钥不会回显。',
                  )}
                </small>
              </label>
            </fieldset>
          )}
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <div className="pm-actions">
            <button type="button" data-cancel disabled={busy} onClick={() => finish()}>
              {t('Cancel', '取消')}
            </button>
            <button className={removing ? 'pm-confirm' : 'primary'} type="submit" disabled={busy}>
              {busy
                ? t('Saving…', '保存中…')
                : change.mode === 'edit'
                  ? t('Save changes', '保存修改')
                  : deactivate
                    ? t('Delete and cancel runs', '删除并取消任务')
                    : title}
            </button>
          </div>
        </form>
      </div>
    </EditorDialog>
  );
}
