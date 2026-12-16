import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { request } from './api.js';
import type { ProviderChoice, Role } from './api.js';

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
type Tab = 'Members' | 'Providers' | 'Budgets' | 'Operations audit' | 'Session audit';

const budgetFields = [
  ['dailyTokenLimit', 'Daily token limit'],
  ['monthlyTokenLimit', 'Monthly token limit'],
  ['dailyCostLimitUsd', 'Daily cost limit (USD)'],
  ['monthlyCostLimitUsd', 'Monthly cost limit (USD)'],
  ['perTaskBudgetCapUsd', 'Per-task cap (USD)'],
] as const;

function Dialog({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <header>
        <h2>{title}</h2>
        <button className="icon-button" aria-label="Close dialog" onClick={close}>
          ×
        </button>
      </header>
      {children}
    </dialog>
  );
}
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
  return (
    <div className="field-grid">
      {budgetFields
        .filter(([name]) => task || name !== 'perTaskBudgetCapUsd')
        .map(([name, label]) => (
          <Field
            key={name}
            name={name}
            label={label}
            type="number"
            value={value[name]}
            step={name.endsWith('TokenLimit') ? '1' : 'any'}
          />
        ))}
      <label>
        When over budget
        <select name="budgetPolicy" defaultValue={value.budgetPolicy ?? 'block'}>
          <option value="block">Block execution</option>
          <option value="alert">Warn and continue</option>
        </select>
      </label>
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
  return (
    <>
      <label>
        Workspace directories{' '}
        <textarea
          name="allowedWorkspaces"
          rows={2}
          defaultValue={value.allowedWorkspaces?.join('\n')}
          placeholder="One absolute path per line"
        />
      </label>
      <label>
        Allowed Modes{' '}
        <textarea
          name="allowedModes"
          rows={2}
          defaultValue={value.allowedModes?.join('\n')}
          placeholder="default@1"
        />
      </label>
      <fieldset>
        <legend>Allowed Providers</legend>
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
        {!providers.some((item) => !item.ownerId) && <p className="muted">No organization Providers</p>}
      </fieldset>
      <label className="check-row">
        <input type="checkbox" name="allowCustomProvider" defaultChecked={value.allowCustomProvider} />
        Allow member-managed Providers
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
  if (!usage) return null;
  return (
    <div className="cost-pair">
      {(['daily', 'monthly'] as const).map((key) => (
        <div key={key}>
          <span>{key === 'daily' ? 'Today (UTC)' : 'This month (UTC)'}</span>
          <strong>${usage[key].cost.toFixed(4)}</strong>
          <small>{usage[key].tokens.toLocaleString()} tokens</small>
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
        if (active) setError('Could not load reservations. Refresh to retry.');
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
      setError('Confirm the Host check and enter a reason.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      await request('/api/org/reservations/' + encodeURIComponent(selected.dispatchId) + '/release', 'POST', {
        confirmedNoRun: true,
        reason,
      });
      setReceipt('Released reservation ' + selected.dispatchId + '.');
      select(undefined);
      setBefore(undefined);
      refresh();
    } catch {
      setError('Release was not confirmed. Refresh and check the Run before retrying.');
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
    <section className="management-form" aria-label="Reservation review">
      <h2>Pending reservations</h2>
      <p className="muted">
        Submissions without a Run ID appear after 15 minutes. Keep the hold if the outcome is uncertain.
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
      {!page && !error && <p role="status">Loading reservations…</p>}
      {page?.entries.length === 0 && (
        <p>{before ? 'No older reservations.' : 'No reservations need review.'}</p>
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
            Review
          </button>
        </div>
      ))}
      {before && (
        <button className="secondary" onClick={() => setBefore(undefined)}>
          Newest reservations
        </button>
      )}
      {page?.nextBefore && (
        <button className="secondary" onClick={() => setBefore(page.nextBefore)}>
          Older reservations
        </button>
      )}
      {selected && (
        <Dialog title="Review reservation" close={close}>
          <form className="management-form" onSubmit={release} style={{ overflowWrap: 'anywhere' }}>
            <p>
              {memberName(selected.memberId)} · {new Date(selected.admitted).toLocaleString()}
            </p>
            <p>Workspace · {selected.workspace}</p>
            <p>Session · {selected.sessionId}</p>
            <p>Dispatch · {selected.dispatchId}</p>
            <p>
              Releasing returns {selected.tokens.toLocaleString()} tokens and {selected.cost.toFixed(4)} USD
              to the budget. This action is audited.
            </p>
            <label>
              Reason
              <input name="reason" maxLength={256} required disabled={saving} />
            </label>
            <label>
              <input type="checkbox" name="confirmed" required disabled={saving} /> I checked the Host and
              confirmed no Run was created.
            </label>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <button className="primary" disabled={saving}>
              {saving ? 'Releasing…' : 'Release reservation'}
            </button>
            <button type="button" className="secondary" disabled={saving} onClick={close}>
              Keep reservation
            </button>
          </form>
        </Dialog>
      )}
    </section>
  );
}

export function Organization({ onPolicyChange }: { onPolicyChange: () => void }) {
  const [tab, setTab] = useState<Tab>('Members');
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
  const auditTrack = tab === 'Operations audit' ? 'operations' : tab === 'Session audit' ? 'sessions' : '';
  useEffect(() => {
    let active = true;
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
  }, [revision]);
  useEffect(() => {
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
      setError(reason instanceof Error ? reason.message : 'Request failed');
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
    <div className="org-view">
      <div className="org-heading">
        <div>
          <h1>{settings?.name ?? 'Organization'}</h1>
        </div>
        <button className="secondary" onClick={() => setRevision((value) => value + 1)}>
          Refresh
        </button>
      </div>
      <nav className="tab-list" aria-label="Organization">
        {(['Members', 'Providers', 'Budgets', 'Operations audit', 'Session audit'] as const).map((item) => (
          <button
            key={item}
            aria-current={tab === item ? 'page' : undefined}
            onClick={() => {
              setTab(item);
              setError('');
              setAudit({ entries: [] });
              setFilter('');
            }}
          >
            {item}
          </button>
        ))}
      </nav>
      {!member && !provider && !reset && errorBox}
      {tab === 'Members' && (
        <>
          <div className="section-heading">
            <h2>Members</h2>
            <button className="primary" onClick={() => setMember('new')}>
              Add member
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Role</th>
                  <th>Status</th>
                  <th>Daily usage</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {members.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.displayName}</strong>
                      <small>{item.username}</small>
                    </td>
                    <td>{item.role}</td>
                    <td>
                      {item.status}
                      {item.mustChangePassword && item.status === 'active' ? ' · Initial password' : ''}
                    </td>
                    <td>
                      {item.usage
                        ? item.usage.daily.tokens.toLocaleString() +
                          ' tokens · $' +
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
                        Edit
                      </button>
                      <button
                        onClick={() => {
                          setError('');
                          setReset(item);
                        }}
                      >
                        Reset password
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {tab === 'Providers' && (
        <>
          <div className="section-heading">
            <h2>Providers</h2>
            <button className="primary" onClick={() => setProvider('new')}>
              Add Provider
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Model</th>
                  <th>Endpoint</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {providers.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.label}</strong>
                      <small>{item.ownerId ? 'Member-managed' : 'Organization'}</small>
                    </td>
                    <td>{item.modelId}</td>
                    <td>{item.baseURL}</td>
                    <td>
                      <button
                        onClick={() => {
                          setError('');
                          setProvider(item);
                        }}
                      >
                        Edit
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {tab === 'Budgets' && settings && (
        <>
          <Spend usage={settings.usage} />
          <ReservationReview
            members={members}
            revision={revision}
            refresh={() => setRevision((v) => v + 1)}
          />
          <form
            className="management-form"
            onSubmit={(event) =>
              submit(event, async (data) => {
                await request('/api/org/settings', 'PATCH', budgetValues(data));
              })
            }
          >
            <h2>Organization limits</h2>
            <BudgetFields value={settings.budget} task={false} />
            <button className="primary" disabled={busy}>
              Save limits
            </button>
          </form>
          <form
            className="management-form"
            onSubmit={(event) =>
              submit(event, async (data) => {
                await request('/api/org/settings', 'PATCH', {
                  defaults: { ...policyValues(data), ...budgetValues(data) },
                });
              })
            }
          >
            <h2>Defaults for new members</h2>
            <PolicyFields value={settings.defaults} providers={providers} />
            <BudgetFields value={settings.defaults} />
            <button className="primary" disabled={busy}>
              Save defaults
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
                if (String(value).trim()) next.set(key, String(value).trim());
              setFilter(next.toString());
              setRevision((value) => value + 1);
            }}
          >
            <Field label="Action" name="action" />
            <Field label="Target" name="target" />
            <label>
              Member
              <select name="memberId">
                <option value="">All members</option>
                {members.map((item) => (
                  <option value={item.id} key={item.id}>
                    {item.username}
                  </option>
                ))}
              </select>
            </label>
            <Field label="From (UTC)" name="from" type="date" />
            <Field label="Through (UTC)" name="through" type="date" />
            <button type="submit" className="secondary">
              Filter
            </button>
          </form>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Member</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {audit.entries.map((entry) => (
                  <tr key={entry.id}>
                    <td>
                      <time dateTime={entry.occurredAt}>{new Date(entry.occurredAt).toLocaleString()}</time>
                    </td>
                    <td>{members.find((item) => item.id === entry.memberId)?.username ?? '—'}</td>
                    <td>{entry.action}</td>
                    <td>{entry.target ?? '—'}</td>
                    <td>
                      {Object.keys(entry.detail).length > 0 && (
                        <details>
                          <summary>View</summary>
                          <pre>{JSON.stringify(entry.detail, null, 2)}</pre>
                        </details>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!audit.entries.length && <p className="muted">No audit entries</p>}
          {audit.nextBefore && (
            <button
              className="secondary"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const query = new URLSearchParams(filter);
                  query.set('before', String(audit.nextBefore));
                  const next = await request<AuditPage>('/api/org/audit/' + auditTrack + '?' + query);
                  setAudit({ ...next, entries: [...audit.entries, ...next.entries] });
                }, false)
              }
            >
              Older entries
            </button>
          )}
        </>
      )}
      {member && (
        <Dialog title={selected ? 'Edit member' : 'Add member'} close={() => setMember(undefined)}>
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
              {!selected && <Field label="Username" name="username" required />}
              <Field label="Display name" name="displayName" required value={selected?.displayName} />
              <label>
                Role
                <select name="role" defaultValue={selected?.role ?? 'member'}>
                  <option value="member">Member</option>
                  <option value="viewer">Viewer</option>
                  <option value="org_admin">Administrator</option>
                </select>
              </label>
              {selected && (
                <label>
                  Status
                  <select name="status" defaultValue={selected.status}>
                    <option value="active">Active</option>
                    <option value="disabled">Disabled</option>
                  </select>
                </label>
              )}
            </div>
            <PolicyFields value={selected ?? settings?.defaults ?? {}} providers={providers} />
            {selected && <Spend usage={selected.usage} />}
            <BudgetFields value={selected ?? settings?.defaults ?? {}} />
            <button className="primary" disabled={busy}>
              {selected ? 'Save member' : 'Create member'}
            </button>
          </form>
        </Dialog>
      )}
      {provider && (
        <Dialog
          title={selectedProvider ? 'Edit Provider' : 'Add Provider'}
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
              <Field label="Name" name="label" value={selectedProvider?.label} required />
              <Field label="Model ID" name="modelId" value={selectedProvider?.modelId} required />
              <label>
                Protocol
                <select name="protocol" defaultValue={selectedProvider?.protocol ?? 'openai-responses'}>
                  {['openai-responses', 'openai-chat', 'anthropic', 'gemini'].map((value) => (
                    <option key={value}>{value}</option>
                  ))}
                </select>
              </label>
              <Field label="Base URL" name="baseURL" type="url" value={selectedProvider?.baseURL} required />
              <Field
                label={selectedProvider ? 'Replace API key' : 'API key'}
                name="apiKey"
                type="password"
                required={!selectedProvider}
              />
              <Field
                label="Context window"
                name="contextWindow"
                type="number"
                required
                step="1"
                value={selectedProvider?.contextWindow ?? 128000}
              />
              <Field
                label="Max output tokens"
                name="maxOutputTokens"
                type="number"
                required
                step="1"
                value={selectedProvider?.maxOutputTokens ?? 16384}
              />
              <Field
                label="Input USD / million"
                name="inputPerMillion"
                type="number"
                required
                value={selectedProvider?.inputPerMillion}
              />
              <Field
                label="Output USD / million"
                name="outputPerMillion"
                type="number"
                required
                value={selectedProvider?.outputPerMillion}
              />
            </div>
            <button className="primary" disabled={busy}>
              Save Provider
            </button>
          </form>
        </Dialog>
      )}
      {reset && (
        <Dialog title="Reset password" close={() => setReset(undefined)}>
          {errorBox}
          <p>All active sessions for {reset.displayName} will be signed out.</p>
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
            Generate temporary password
          </button>
        </Dialog>
      )}
      {password && (
        <Dialog title="One-time password" close={() => setPassword('')}>
          <label>
            Temporary password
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
            {copy ? 'Copied' : 'Copy password'}
          </button>
        </Dialog>
      )}
    </div>
  );
}
