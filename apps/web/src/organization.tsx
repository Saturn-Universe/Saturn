import { useEffect, useState, useRef } from 'react';
import type { FormEvent } from 'react';
import { Dialog, SearchSelect, Tabs } from './controls.js';
import { useLocale } from './locale.js';
import { request } from './api.js';
import './organization.css';
import type { Identity, ProviderChoice, Role } from './api.js';

type Usage = { daily: { tokens: number; cost: number }; monthly: { tokens: number; cost: number } };
type Budget = {
  dailyTokenLimit?: number | null;
  monthlyTokenLimit?: number | null;
  dailyCostLimitUsd?: number | null;
  monthlyCostLimitUsd?: number | null;
  perTaskBudgetCapUsd?: number | null;
  budgetPolicy?: 'block' | 'alert';
  usage?: Usage;
};
type Policy = Budget & {
  allowedWorkspaces?: string[];
  allowedModes?: string[];
  allowedProviders?: string[];
  allowCustomProvider?: boolean;
};
type Member = Policy & {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  status: string;
  mustChangePassword: boolean;
};
type Provider = ProviderChoice & {
  baseURL: string;
  protocol: string;
  contextWindow: number;
  maxOutputTokens: number;
  inputPerMillion: number;
  outputPerMillion: number;
  ownerId: string | null;
};
type Settings = { name: string; budget: Budget; defaults: Policy; usage: Usage };
type Audit = {
  id: number;
  occurredAt: string;
  memberId: string | null;
  action: string;
  target: string | null;
  detail: object;
};
type AuditPage = { entries: Audit[]; nextBefore?: number };
type Tab = 'Access' | 'Members' | 'Providers' | 'Budgets' | 'Operations audit' | 'Session audit';

const budgetFields = [
  ['dailyTokenLimit', 'Daily token limit', '每日词元上限'],
  ['monthlyTokenLimit', 'Monthly token limit', '每月词元上限'],
  ['dailyCostLimitUsd', 'Daily cost limit (USD)', '每日费用上限（美元）'],
  ['monthlyCostLimitUsd', 'Monthly cost limit (USD)', '每月费用上限（美元）'],
  ['perTaskBudgetCapUsd', 'Per-task cap (USD)', '单任务费用上限（美元）'],
] as const;

function Field({
  label,
  name,
  value,
  type = 'text',
  required,
  step,
}: {
  label: string;
  name: string;
  value?: string | number | null | undefined;
  type?: string;
  required?: boolean;
  step?: string;
}) {
  return (
    <label>
      {label}
      <input
        name={name}
        type={type}
        defaultValue={value ?? ''}
        required={required}
        {...(type === 'number' ? { min: 0, step: step ?? 'any' } : {})}
      />
    </label>
  );
}
function BudgetFields({ value, task = true }: { value: Budget; task?: boolean }) {
  const { t } = useLocale();
  return (
    <div className="field-grid">
      {budgetFields
        .filter(([name]) => task || name !== 'perTaskBudgetCapUsd')
        .map(([name, label, cn]) => (
          <Field
            key={name}
            name={name}
            label={t(label, cn)}
            type="number"
            value={value[name]}
            step={name.endsWith('TokenLimit') ? '1' : 'any'}
          />
        ))}
      <div className="sc-field">
        <span>{t('When over budget', '超出预算时')}</span>
        <SearchSelect
          label={t('When over budget', '超出预算时')}
          name="budgetPolicy"
          defaultValue={value.budgetPolicy ?? 'block'}
          options={[
            { value: 'block', label: t('Block execution', '阻止运行') },
            { value: 'alert', label: t('Warn and continue', '提醒并继续') },
          ]}
        />
      </div>
    </div>
  );
}
function budgetValues(form: FormData) {
  return Object.fromEntries([
    ...budgetFields
      .filter(([name]) => form.has(name))
      .map(([name]) => [name, form.get(name) === '' ? null : Number(form.get(name))]),
    ['budgetPolicy', form.get('budgetPolicy')],
  ]);
}
function PolicyFields({ value, providers }: { value: Policy; providers: Provider[] }) {
  const { t } = useLocale();
  return (
    <>
      <label>
        {t('Workspace directories', '工作区目录')}
        <textarea
          name="allowedWorkspaces"
          rows={2}
          defaultValue={value.allowedWorkspaces?.join('\n')}
          placeholder={t('One absolute path per line', '每行填写一个绝对路径')}
        />
      </label>
      <label>
        {t('Allowed Modes', '可用 Mode')}
        <textarea
          name="allowedModes"
          rows={2}
          defaultValue={value.allowedModes?.join('\n')}
          placeholder="default@1"
        />
      </label>
      <fieldset>
        <legend>{t('Allowed Providers', '可用模型服务')}</legend>
        {providers
          .filter((item) => !item.ownerId)
          .map((provider) => (
            <label className="check-row" key={provider.id}>
              <input
                type="checkbox"
                name="allowedProviders"
                value={provider.id}
                defaultChecked={value.allowedProviders?.includes(provider.id)}
              />
              {provider.label} · {provider.modelId}
            </label>
          ))}
        {!providers.some((item) => !item.ownerId) && (
          <p className="muted">{t('No organization Providers', '暂无组织模型服务')}</p>
        )}
      </fieldset>
      <label className="check-row">
        <input type="checkbox" name="allowCustomProvider" defaultChecked={value.allowCustomProvider} />
        {t('Allow member-managed Providers', '允许成员自行管理模型服务')}
      </label>
    </>
  );
}
function policyValues(form: FormData) {
  const split = (key: string) =>
    String(form.get(key) ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  return {
    allowedWorkspaces: split('allowedWorkspaces'),
    allowedModes: split('allowedModes'),
    allowedProviders: form.getAll('allowedProviders'),
    allowCustomProvider: form.has('allowCustomProvider'),
  };
}
function Spend({ usage }: { usage?: Usage | undefined }) {
  const { t } = useLocale();
  if (!usage) return null;
  return (
    <div className="cost-pair">
      {(['daily', 'monthly'] as const).map((key) => (
        <div key={key}>
          <span>
            {key === 'daily' ? t('Today (UTC)', '今日 (UTC)') : t('This month (UTC)', '本月 (UTC)')}
          </span>
          <strong>${usage[key].cost.toFixed(4)}</strong>
          <small>
            {usage[key].tokens.toLocaleString()} {t('tokens', '词元')}
          </small>
        </div>
      ))}
    </div>
  );
}

type Hold = {
  dispatchId: string;
  memberId: string;
  workspace: string;
  sessionId: string;
  modelId: string;
  admitted: number;
  tokens: number;
  cost: number;
};
type Holds = { entries: Hold[]; nextBefore?: number };

function ReservationReview({
  members,
  revision,
  refresh,
}: {
  members: Member[];
  revision: number;
  refresh: () => void;
}) {
  const { t } = useLocale();
  const [page, setPage] = useState<Holds>();
  const [before, setBefore] = useState<number>();
  const [selected, select] = useState<Hold>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState('');
  useEffect(() => {
    let active = true;
    setPage(undefined);
    setError('');
    void request<Holds>('/api/org/reservations' + (before ? '?before=' + before : '')).then(
      (result) => {
        if (active) setPage(result);
      },
      () => {
        if (active)
          setError(t('Could not load reservations. Refresh to retry.', '无法加载预占记录，请刷新重试。'));
      },
    );
    return () => {
      active = false;
    };
  }, [before, revision]);
  async function release(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || saving) return;
    const data = new FormData(event.currentTarget);
    const reason = String(data.get('reason') ?? '').trim();
    if (!reason || !data.has('confirmed')) {
      setError(t('Confirm the Host check and enter a reason.', '请核对 Host 记录，勾选确认并填写原因。'));
      return;
    }
    setSaving(true);
    setError('');
    try {
      await request('/api/org/reservations/' + encodeURIComponent(selected.dispatchId) + '/release', 'POST', {
        confirmedNoRun: true,
        reason,
      });
      setReceipt(t('Released reservation ', '已释放预占记录 ') + selected.dispatchId + '.');
      select(undefined);
      setBefore(undefined);
      refresh();
    } catch {
      setError(
        t(
          'Release was not confirmed. Refresh and check the Run before retrying.',
          '未确认释放结果，请刷新并核对运行记录后再试。',
        ),
      );
    } finally {
      setSaving(false);
    }
  }
  const memberName = (id: string) => members.find((m) => m.id === id)?.username ?? id;
  const close = () => {
    if (!saving) {
      select(undefined);
      setError('');
    }
  };
  return (
    <section className="management-form" aria-label={t('Reservation review', '预占审核')}>
      <h2>{t('Pending reservations', '待审核的预占记录')}</h2>
      <p className="muted">
        {t(
          'Submissions without a Run ID appear after 15 minutes. Keep the hold if the outcome is uncertain.',
          '提交 15 分钟后仍未关联 Run ID 的记录会显示在这里。若无法确认运行结果，请保留预占额度。',
        )}
      </p>
      {receipt && (
        <p role="status" style={{ overflowWrap: 'anywhere' }}>
          {receipt}
        </p>
      )}
      {!selected && error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {!page && !error && <p role="status">{t('Loading reservations…', '正在加载预占记录…')}</p>}
      {page?.entries.length === 0 && (
        <p>
          {before
            ? t('No older reservations.', '没有更早的预占记录。')
            : t('No reservations need review.', '暂无需要审核的预占记录。')}
        </p>
      )}
      {page?.entries.map((row) => (
        <div key={row.dispatchId} className="section-heading">
          <div style={{ overflowWrap: 'anywhere' }}>
            <strong>
              {memberName(row.memberId)} · {row.modelId}
            </strong>
            <p>
              {row.tokens.toLocaleString()} tokens · ${row.cost.toFixed(4)} USD
            </p>
            <small>
              {new Date(row.admitted).toLocaleString()} · {row.sessionId}
            </small>
          </div>
          <button
            className="secondary"
            onClick={() => {
              setReceipt('');
              select(row);
            }}
          >
            {t('Review', '审核')}
          </button>
        </div>
      ))}
      {before && (
        <button className="secondary" onClick={() => setBefore(undefined)}>
          {t('Newest reservations', '最新记录')}
        </button>
      )}
      {page?.nextBefore && (
        <button className="secondary" onClick={() => setBefore(page.nextBefore)}>
          {t('Older reservations', '更早的记录')}
        </button>
      )}
      {selected && (
        <Dialog title={t('Review reservation', '审核预占记录')} close={close}>
          <form className="management-form" onSubmit={release} style={{ overflowWrap: 'anywhere' }}>
            <p>
              {memberName(selected.memberId)} · {new Date(selected.admitted).toLocaleString()}
            </p>
            <p>
              {t('Workspace · ', '工作区 · ')}
              {selected.workspace}
            </p>
            <p>
              {t('Session · ', '会话 · ')}
              {selected.sessionId}
            </p>
            <p>
              {t('Dispatch · ', '派发编号 · ')}
              {selected.dispatchId}
            </p>
            <p>
              {t('Release to budget', '释放至预算')} · {selected.tokens.toLocaleString()} tokens ·{' '}
              {selected.cost.toFixed(4)} USD · {t('This action is audited.', '此次操作会记入审计日志。')}
            </p>
            <label>
              {t('Reason', '释放原因')}
              <input name="reason" maxLength={256} required disabled={saving} />
            </label>
            <label>
              <input type="checkbox" name="confirmed" required disabled={saving} />{' '}
              {t(
                'I checked the Host and confirmed no Run was created.',
                '我已核对 Host 记录，确认未创建 Run。',
              )}
            </label>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button className="primary" disabled={saving}>
              {saving ? t('Releasing…', '正在释放…') : t('Release reservation', '释放预占额度')}
            </button>
            <button type="button" className="secondary" disabled={saving} onClick={close}>
              {t('Keep reservation', '保留预占额度')}
            </button>
          </form>
        </Dialog>
      )}
    </section>
  );
}

function Access({ identity, profile }: { identity: Identity; profile: Member | undefined }) {
  const { t } = useLocale();
  const unlimited = t('Unlimited', '不限');
  const cap = (n: number | null | undefined, price = false) =>
    typeof n === 'number'
      ? (price ? '$' : '') + n.toLocaleString(undefined, { maximumFractionDigits: 8 })
      : unlimited;
  return (
    <section className="org-access">
      {identity.role === 'viewer' && (
        <p>
          {t(
            'Read-only access. You can review your sessions and usage.',
            '只读权限。你可以查看自己的会话和用量。',
          )}
        </p>
      )}
      <h2>{t('Personal budget', '个人预算')}</h2>
      {profile?.usage && (
        <>
          <div className="org-grids">
            {(['daily', 'monthly'] as const).map((k) => {
              const used = profile.usage![k];
              const tokens = k === 'daily' ? profile.dailyTokenLimit : profile.monthlyTokenLimit;
              const price = k === 'daily' ? profile.dailyCostLimitUsd : profile.monthlyCostLimitUsd;
              return (
                <section key={k}>
                  <h3>
                    {k === 'daily' ? t('Today (UTC)', '今日 (UTC)') : t('This month (UTC)', '本月 (UTC)')}
                  </h3>
                  <strong>{used.tokens.toLocaleString()}</strong> / {cap(tokens)} {t('tokens', '词元')}
                  {!!tokens && (
                    <progress
                      aria-label={t('Tokens', '词元')}
                      value={Math.min(tokens, used.tokens)}
                      max={tokens}
                    />
                  )}
                  <p>
                    ${used.cost.toFixed(4)} / {cap(price, true)}
                  </p>
                  {!!price && (
                    <progress aria-label={t('Cost', '费用')} value={Math.min(price, used.cost)} max={price} />
                  )}
                </section>
              );
            })}
          </div>
          <p className="muted">
            {t('Per-task cap', '单任务费用上限')} · {cap(profile.perTaskBudgetCapUsd, true)} ·{' '}
            {profile.budgetPolicy === 'alert'
              ? t('Alert on limit', '超限告警')
              : t('Block on limit', '超限拦截')}
          </p>
        </>
      )}
      <h2>{t('Assigned resources', '授权资源')}</h2>
      <div className="org-grids">
        {[
          { label: t('Workspaces', '工作区'), items: identity.allowedWorkspaces },
          { label: t('Allowed Modes', '可用 Mode'), items: identity.allowedModes },
          {
            label: t('Providers', '模型服务'),
            items: identity.providers?.map((p) => p.label + ' · ' + p.modelId),
          },
        ].map(({ label, items }) => (
          <section key={label}>
            <h3>{label}</h3>
            {items?.length ? (
              items.map((item, i) => <p key={i}>{item}</p>)
            ) : (
              <span className="muted">{t('None assigned', '尚未分配')}</span>
            )}
          </section>
        ))}
      </div>
      <p className="muted">
        {t(
          'Mode access controls which Modes you can select. It does not describe their file or network permissions.',
          '此处仅列出可选择的 Mode，不代表其文件或网络权限。',
        )}
      </p>
    </section>
  );
}
export function Organization({
  identity,
  onPolicyChange,
  providersFirst,
}: {
  identity: Identity;
  onPolicyChange: () => void;
  providersFirst: boolean;
}) {
  const { t } = useLocale();

  const roles = [
    { value: 'member', label: t('Member', '成员') },
    { value: 'viewer', label: t('Viewer', '只读成员') },
    { value: 'org_admin', label: t('Administrator', '管理员') },
  ];
  const statuses = [
    { value: 'active', label: t('Active', '启用') },
    { value: 'disabled', label: t('Disabled', '已停用') },
  ];
  const admin = identity.role === 'org_admin';
  const manageProviders = admin || (identity.role === 'member' && !!identity.allowCustomProvider);
  const [profile, setProfile] = useState<Member>();
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<Tab>(providersFirst ? 'Providers' : admin ? 'Members' : 'Access');
  const title = admin ? t('Organization', '组织管理') : t('My access', '我的权限');
  const tabs: { value: Tab; label: string }[] = [
    admin
      ? { value: 'Members', label: t('Members', '成员') }
      : { value: 'Access', label: t('Access & usage', '权限与用量') },
    { value: 'Providers', label: t('Providers', '模型服务') },
  ];
  if (admin)
    tabs.push(
      { value: 'Budgets', label: t('Budgets', '预算') },
      { value: 'Operations audit', label: t('Operations audit', '操作审计') },
    );
  tabs.push({
    value: 'Session audit',
    label: admin ? t('Session audit', '会话审计') : t('My session history', '我的会话记录'),
  });
  const auditTicket = useRef(0);
  const [members, setMembers] = useState<Member[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [settings, setSettings] = useState<Settings>();
  const [member, setMember] = useState<Member | 'new'>();
  const [provider, setProvider] = useState<Provider | 'new'>();
  const [reset, setReset] = useState<Member>();
  const [password, setPassword] = useState('');
  const [copy, setCopy] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [audit, setAudit] = useState<AuditPage>({ entries: [] });
  const [filter, setFilter] = useState('');
  const matchingMembers = members.filter((m) =>
    (m.username + ' ' + m.displayName).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const visibleEntries = audit.entries.filter((entry) => admin || entry.memberId === identity.id);
  const auditTrack = tab === 'Operations audit' ? 'operations' : tab === 'Session audit' ? 'sessions' : '';
  useEffect(() => {
    let active = true;
    if (!admin) {
      const load = () =>
        void request<Member & { providers: Provider[] }>('/api/org/me').then(
          (person) => {
            if (!active) return;
            if (person.id !== identity.id || person.role !== identity.role) {
              window.dispatchEvent(new Event('saturn-session'));
              return;
            }
            setProfile(person);
            setProviders(person.providers ?? []);
          },
          (reason: Error) => {
            if (active) setError(reason.message);
          },
        );
      load();
      const timer = setInterval(() => {
        if (!document.hidden) load();
      }, 30000);
      return () => {
        active = false;
        clearInterval(timer);
      };
    }
    void Promise.all([
      request<Member[]>('/api/org/members'),
      request<Provider[]>('/api/org/providers'),
      request<Settings>('/api/org/settings'),
    ]).then(
      ([people, routes, org]) => {
        if (active) {
          setMembers(people);
          setProviders(routes);
          setSettings(org);
        }
      },
      (reason: Error) => {
        if (active) setError(reason.message);
      },
    );
    return () => {
      active = false;
    };
  }, [revision, admin, identity]);
  useEffect(() => {
    auditTicket.current++;
    if (!auditTrack) return;
    let active = true;
    void request<AuditPage>('/api/org/audit/' + auditTrack + '?' + filter).then(
      (result) => {
        if (active) setAudit(result);
      },
      (reason: Error) => {
        if (active) setError(reason.message);
      },
    );
    return () => {
      active = false;
    };
  }, [auditTrack, filter, revision]);

  async function act(fn: () => Promise<void>, changes = true) {
    setError('');
    setBusy(true);
    try {
      await fn();
      if (changes) {
        setRevision((value) => value + 1);
        onPolicyChange();
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('Request failed', '请求失败'));
    } finally {
      setBusy(false);
    }
  }
  const submit = (event: FormEvent<HTMLFormElement>, fn: (data: FormData) => Promise<void>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void act(() => fn(data));
  };
  const selected = member === 'new' ? undefined : member;
  const selectedProvider = provider === 'new' ? undefined : provider;
  const errorBox = error && (
    <p role="alert" className="form-error">
      {error}
    </p>
  );
  return (
    <div className="org-view" data-role={identity.role}>
      <div className="org-heading">
        <div>
          <small>
            {roles.find((r) => r.value === identity.role)?.label} · {identity.username}
          </small>
          <h1>{admin ? (settings?.name ?? title) : identity.displayName}</h1>
        </div>
        <button
          className="secondary"
          onClick={() => {
            setError('');
            setRevision((value) => value + 1);
            onPolicyChange();
          }}
        >
          {t('Refresh', '刷新')}
        </button>
      </div>
      <Tabs<Tab>
        label={title}
        items={tabs}
        value={tab}
        onChange={(item) => {
          setTab(item);
          setError('');
          setAudit({ entries: [] });
          setFilter('');
        }}
      />
      {!member && !provider && !reset && errorBox}
      {tab === 'Access' && !admin && <Access identity={identity} profile={profile} />}
      {admin && tab === 'Members' && (
        <>
          <div className="section-heading">
            <h2>
              {t('Members', '成员')} · {members.length}
            </h2>
            <input
              type="search"
              aria-label={t('Search members', '搜索成员')}
              placeholder={t('Search members', '搜索成员')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button className="primary" onClick={() => setMember('new')}>
              {t('Add member', '添加成员')}
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('Account', '账号')}</th>
                  <th>{t('Role', '角色')}</th>
                  <th>{t('Status', '状态')}</th>
                  <th>{t('Daily usage', '今日用量')}</th>
                  <th>{t('Actions', '管理')}</th>
                </tr>
              </thead>
              <tbody>
                {matchingMembers.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.displayName}</strong>
                      <small>{item.username}</small>
                    </td>
                    <td>{roles.find((role) => role.value === item.role)?.label ?? item.role}</td>
                    <td>
                      {statuses.find((status) => status.value === item.status)?.label ?? item.status}
                      {item.mustChangePassword && item.status === 'active'
                        ? t(' · Initial password', ' · 待改密')
                        : ''}
                    </td>
                    <td>
                      {item.usage
                        ? item.usage.daily.tokens.toLocaleString() +
                          t(' tokens · $', ' 词元 · $') +
                          item.usage.daily.cost.toFixed(4)
                        : '—'}
                    </td>
                    <td className="row-actions">
                      <button
                        onClick={() => {
                          setError('');
                          setMember(item);
                        }}
                      >
                        {t('Edit', '编辑')}
                      </button>
                      <button
                        onClick={() => {
                          setError('');
                          setReset(item);
                        }}
                      >
                        {t('Reset password', '重置密码')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {tab === 'Members' && settings && !matchingMembers.length && (
        <p className="muted">{t('No members match your search.', '未找到匹配的成员。')}</p>
      )}
      {tab === 'Providers' && (
        <>
          <div className="section-heading">
            <h2>{t('Providers', '模型服务')}</h2>
            {manageProviders && (
              <button className="primary" onClick={() => setProvider('new')}>
                {t('Add Provider', '添加服务')}
              </button>
            )}
          </div>
          {!admin && (
            <p className="muted">
              {manageProviders
                ? t(
                    'Use the exact route and pricing approved by your administrator.',
                    '请使用管理员批准的完整服务地址和费率。',
                  )
                : t('Managed by your organization', '由组织管理')}
            </p>
          )}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('Provider', '服务商')}</th>
                  <th>{t('Model', '模型')}</th>
                  {manageProviders && (
                    <>
                      <th>{t('Endpoint', '服务地址')}</th>
                      <th>{t('Actions', '管理')}</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {providers.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.label}</strong>
                      <small>
                        {item.ownerId ? t('Member-managed', '成员管理') : t('Organization', '组织')}
                      </small>
                    </td>
                    <td>{item.modelId}</td>
                    {manageProviders && (
                      <>
                        <td>{item.baseURL ?? '—'}</td>
                        <td>
                          {admin || item.ownerId === identity.id ? (
                            <button
                              onClick={() => {
                                setError('');
                                setProvider(item);
                              }}
                            >
                              {t('Edit', '编辑')}
                            </button>
                          ) : (
                            '—'
                          )}
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {tab === 'Providers' && (settings || profile) && !providers.length && (
        <p className="muted">{t('No providers available.', '暂无可用服务。')}</p>
      )}
      {admin && tab === 'Budgets' && settings && (
        <>
          <Spend usage={settings.usage} />
          <ReservationReview
            members={members}
            revision={revision}
            refresh={() => setRevision((v) => v + 1)}
          />
          <form
            key={JSON.stringify(settings.budget)}
            className="management-form"
            onSubmit={(event) =>
              submit(event, async (data) => {
                await request('/api/org/settings', 'PATCH', budgetValues(data));
              })
            }
          >
            <h2>{t('Organization limits', '组织预算上限')}</h2>
            <BudgetFields value={settings.budget} task={false} />
            <button className="primary" disabled={busy}>
              {t('Save limits', '保存上限')}
            </button>
          </form>
          <form
            key={JSON.stringify(settings.defaults)}
            className="management-form"
            onSubmit={(event) =>
              submit(event, async (data) => {
                await request('/api/org/settings', 'PATCH', {
                  defaults: { ...policyValues(data), ...budgetValues(data) },
                });
              })
            }
          >
            <h2>{t('Defaults for new members', '新成员默认策略')}</h2>
            <PolicyFields value={settings.defaults} providers={providers} />
            <BudgetFields value={settings.defaults} />
            <button className="primary" disabled={busy}>
              {t('Save defaults', '保存默认策略')}
            </button>
          </form>
        </>
      )}
      {auditTrack && (
        <>
          <form
            className="audit-filter"
            key={auditTrack}
            onSubmit={(event) => {
              event.preventDefault();
              const values = new FormData(event.currentTarget);
              setAudit({ entries: [] });
              const next = new URLSearchParams();
              for (const [key, value] of values)
                if (String(value).trim())
                  next.set(key, String(value).trim() + (key === 'through' ? 'T23:59:59.999Z' : ''));
              setFilter(next.toString());
              setRevision((value) => value + 1);
            }}
          >
            <Field label={t('Action', '操作')} name="action" />
            <Field label={t('Target', '对象')} name="target" />
            {admin && (
              <div className="sc-field">
                <span>{t('Member', '成员')}</span>
                <SearchSelect
                  label={t('Member', '成员')}
                  name="memberId"
                  options={[
                    { value: '', label: t('All members', '所有成员') },
                    ...members.map((item) => ({ value: item.id, label: item.username })),
                  ]}
                />
              </div>
            )}
            <Field label={t('From (UTC)', '开始日期 (UTC)')} name="from" type="date" />
            <Field label={t('Through (UTC)', '结束日期 (UTC)')} name="through" type="date" />
            <button type="submit" className="secondary">
              {t('Filter', '筛选')}
            </button>
          </form>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('Time', '时间')}</th>
                  <th>{t('Member', '成员')}</th>
                  <th>{t('Action', '操作')}</th>
                  <th>{t('Target', '对象')}</th>
                  <th>{t('Details', '详情')}</th>
                </tr>
              </thead>
              <tbody>
                {visibleEntries.map((entry) => (
                  <tr key={entry.id}>
                    <td>
                      <time dateTime={entry.occurredAt}>{new Date(entry.occurredAt).toLocaleString()}</time>
                    </td>
                    <td>
                      {admin
                        ? (members.find((item) => item.id === entry.memberId)?.username ?? '—')
                        : identity.username}
                    </td>
                    <td>{entry.action}</td>
                    <td>{entry.target ?? '—'}</td>
                    <td>
                      {Object.keys(entry.detail).length > 0 && (
                        <details>
                          <summary>{t('View', '查看')}</summary>
                          <pre>{JSON.stringify(entry.detail, null, 2)}</pre>
                        </details>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!visibleEntries.length && <p className="muted">{t('No audit entries', '暂无审计记录')}</p>}
          {audit.nextBefore && (
            <button
              className="secondary"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const query = new URLSearchParams(filter);
                  query.set('before', String(audit.nextBefore));
                  const ticket = auditTicket.current;
                  const next = await request<AuditPage>('/api/org/audit/' + auditTrack + '?' + query);
                  if (ticket === auditTicket.current)
                    setAudit({ ...next, entries: [...audit.entries, ...next.entries] });
                }, false)
              }
            >
              {t('Older entries', '加载更早的记录')}
            </button>
          )}
        </>
      )}
      {member && (
        <Dialog
          title={selected ? t('Edit member', '编辑成员') : t('Add member', '添加成员')}
          close={() => setMember(undefined)}
        >
          <form
            className="management-form"
            onSubmit={(event) =>
              submit(event, async (data) => {
                const payload = { ...Object.fromEntries(data), ...policyValues(data), ...budgetValues(data) };
                const result = await request<{ password?: string }>(
                  selected ? '/api/org/members/' + selected.id : '/api/org/members',
                  selected ? 'PATCH' : 'POST',
                  payload,
                );
                setMember(undefined);
                if (result.password) {
                  setCopy(false);
                  setPassword(result.password);
                }
              })
            }
          >
            {errorBox}
            <div className="field-grid">
              {!selected && <Field label={t('Username', '用户名')} name="username" required />}
              <Field
                label={t('Display name', '显示名称')}
                name="displayName"
                required
                value={selected?.displayName}
              />
              <div className="sc-field">
                <span>{t('Role', '角色')}</span>
                <SearchSelect
                  label={t('Role', '角色')}
                  name="role"
                  defaultValue={selected?.role ?? 'member'}
                  options={roles}
                />
              </div>
              {selected && (
                <div className="sc-field">
                  <span>{t('Status', '状态')}</span>
                  <SearchSelect
                    label={t('Status', '状态')}
                    name="status"
                    defaultValue={selected.status}
                    options={statuses}
                  />
                </div>
              )}
            </div>
            <PolicyFields value={selected ?? settings?.defaults ?? {}} providers={providers} />
            {selected && <Spend usage={selected.usage} />}
            <BudgetFields value={selected ?? settings?.defaults ?? {}} />
            <button className="primary" disabled={busy}>
              {selected ? t('Save member', '保存成员') : t('Create member', '创建成员')}
            </button>
          </form>
        </Dialog>
      )}
      {manageProviders && provider && (
        <Dialog
          title={selectedProvider ? t('Edit Provider', '编辑服务') : t('Add Provider', '添加服务')}
          close={() => setProvider(undefined)}
        >
          <form
            className="management-form"
            onSubmit={(event) =>
              submit(event, async (data) => {
                const payload = Object.fromEntries(
                  [...data]
                    .filter(([key, value]) => key !== 'apiKey' || value !== '')
                    .map(([key, value]) => [
                      key,
                      ['contextWindow', 'maxOutputTokens', 'inputPerMillion', 'outputPerMillion'].includes(
                        key,
                      )
                        ? Number(value)
                        : value,
                    ]),
                );
                await request(
                  selectedProvider ? '/api/org/providers/' + selectedProvider.id : '/api/org/providers',
                  selectedProvider ? 'PATCH' : 'POST',
                  payload,
                );
                setProvider(undefined);
              })
            }
          >
            {errorBox}
            <div className="field-grid">
              <Field label={t('Name', '名称')} name="label" value={selectedProvider?.label} required />
              <Field
                label={t('Model ID', '模型 ID')}
                name="modelId"
                value={selectedProvider?.modelId}
                required
              />
              <div className="sc-field">
                <span>{t('Protocol', '协议')}</span>
                <SearchSelect
                  label={t('Protocol', '协议')}
                  name="protocol"
                  defaultValue={selectedProvider?.protocol ?? 'openai-responses'}
                  options={['openai-responses', 'openai-chat', 'anthropic', 'gemini'].map((value) => ({
                    value,
                    label: value,
                  }))}
                />
              </div>
              <Field
                label={t('Base URL', '服务地址')}
                name="baseURL"
                type="url"
                value={selectedProvider?.baseURL}
                required
              />
              <Field
                label={selectedProvider ? t('Replace API key', '替换 API 密钥') : t('API key', 'API 密钥')}
                name="apiKey"
                type="password"
                required={!selectedProvider}
              />
              <Field
                label={t('Context window', '上下文窗口')}
                name="contextWindow"
                type="number"
                required
                step="1"
                value={selectedProvider?.contextWindow ?? 128000}
              />
              <Field
                label={t('Max output tokens', '最大输出词元数')}
                name="maxOutputTokens"
                type="number"
                required
                step="1"
                value={selectedProvider?.maxOutputTokens ?? 16384}
              />
              <Field
                label={t('Input USD / million', '输入价格（美元 / 百万词元）')}
                name="inputPerMillion"
                type="number"
                required
                value={selectedProvider?.inputPerMillion}
              />
              <Field
                label={t('Output USD / million', '输出价格（美元 / 百万词元）')}
                name="outputPerMillion"
                type="number"
                required
                value={selectedProvider?.outputPerMillion}
              />
            </div>
            <button className="primary" disabled={busy}>
              {t('Save Provider', '保存服务')}
            </button>
          </form>
        </Dialog>
      )}
      {reset && (
        <Dialog title={t('Reset password', '重置密码')} close={() => setReset(undefined)}>
          {errorBox}
          <p>
            {t(
              `All active sessions for ${reset.displayName} will be signed out.`,
              `将退出 ${reset.displayName} 的全部活跃会话。`,
            )}
          </p>
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                const result = await request<{ password: string }>(
                  '/api/org/members/' + reset.id + '/reset-password',
                  'POST',
                  {},
                );
                setReset(undefined);
                setCopy(false);
                setPassword(result.password);
              })
            }
          >
            {t('Generate temporary password', '生成临时密码')}
          </button>
        </Dialog>
      )}
      {password && (
        <Dialog title={t('One-time password', '一次性密码')} close={() => setPassword('')}>
          <label>
            {t('Temporary password', '临时密码')}
            <input readOnly value={password} onFocus={(event) => event.target.select()} />
          </label>
          <button
            className="primary"
            onClick={() => {
              void navigator.clipboard.writeText(password).then(
                () => setCopy(true),
                () => setCopy(false),
              );
            }}
          >
            {copy ? t('Copied', '已复制') : t('Copy password', '复制密码')}
          </button>
        </Dialog>
      )}
    </div>
  );
}
