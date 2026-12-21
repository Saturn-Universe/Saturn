import { PackageImport } from './package-import.js';
import { useState } from 'react';
import * as Collapsible from '@radix-ui/react-collapsible';
import { useLayoutEffect, useRef } from 'react';
import { useLocale } from './locale.js';
import { request } from './api.js';
type Item = {
  package?: boolean;
  valid?: boolean;
  skillName?: string;
  id: string;
  revision: string;
  description?: string;
};
type Draft = { action: 'create' | 'update' | 'remove'; item?: Item };
export function LocalExtensions({ available }: { available: string[] }) {
  const { t } = useLocale();
  const [items, list] = useState<Item[]>();
  const [draft, edit] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [problem, fail] = useState(false);
  const [saved, done] = useState(false);
  const [query, search] = useState('');
  const [limit, more] = useState(10);
  const kind = 'skills';
  const title = t('Manage skills', '管理技能');
  const add = t('Add skill', '添加技能');
  const remove = t('Remove', '移除');
  const update = t('Replace', '替换');
  const note = t(
    'User settings apply across workspaces. Restart the Host after active runs finish to apply changes.',
    '用户配置对所有工作区生效。等待任务结束后，重启 Host 应用更改。',
  );
  const error = (
    <p role="alert">
      {t(
        'Check your input. If the item changed, refresh the list before replacing it.',
        '请检查输入。配置有变化时，请先刷新列表再替换。',
      )}
    </p>
  );
  async function run(form?: FormData) {
    setBusy(true);
    fail(false);
    done(false);
    const url = '/api/local/extensions';
    try {
      if (form && draft) {
        await request(url, 'POST', {
          kind,
          action: draft.action,
          ...Object.fromEntries(form),
          ...(draft.item ? { id: draft.item.id, revision: draft.item.revision } : {}),
        });
        done(true);
        edit(undefined);
        search('');
        more(10);
      }
      const data = await request<{ items: Item[] }>(url, 'POST', { kind, action: 'list' });
      list(data.items);
    } catch {
      fail(true);
    } finally {
      setBusy(false);
    }
  }
  const filtered = (items ?? []).filter((i) =>
    (i.id + ' ' + (i.description ?? '')).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const [importing, showImport] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (draft) {
      opener.current = document.activeElement as HTMLElement;
      panel.current?.querySelector<HTMLElement>('input:not([type=hidden]),textarea,button')?.focus();
    } else opener.current?.focus({ preventScroll: true });
  }, [draft]);
  const close = () => {
    if (!busy) {
      edit(undefined);
      fail(false);
    }
  };
  return (
    <div className="local-extensions" data-editing={!!draft}>
      <div className="extension-list">
        <div className="extension-actions">
          <button className="secondary" disabled={busy || !!draft} onClick={() => void run()}>
            {busy ? t('Loading…', '加载中…') : items ? t('Refresh settings', '刷新配置') : title}
          </button>

          {items && (
            <button
              className="secondary"
              disabled={busy}
              onClick={() => {
                close();
                showImport(false);
                list(undefined);
                search('');
                fail(false);
                done(false);
                more(10);
              }}
            >
              ← {t('Back to inventory', '返回运行清单')}
            </button>
          )}
          {items && (
            <button className="primary" onClick={() => edit({ action: 'create' })} disabled={busy || !!draft}>
              {add}
            </button>
          )}
        </div>
        {problem && !draft && error}
        {items && (
          <>
            <h4>{title}</h4>
            <Collapsible.Root open={importing} onOpenChange={showImport}>
              <Collapsible.Trigger className="secondary">
                {importing ? t('Close import', '收起导入') : t('Import skill package', '导入技能包')}
              </Collapsible.Trigger>
              <Collapsible.Content>
                <PackageImport
                  refresh={() => {
                    void run();
                  }}
                />
              </Collapsible.Content>
            </Collapsible.Root>
            <small>{note}</small>
            {items.length > 10 && (
              <input
                type="search"
                value={query}
                aria-label={t('Find configuration', '查找配置')}
                onChange={(e) => {
                  search(e.target.value);
                  more(10);
                }}
              />
            )}
            {saved && (
              <p role="status">
                {t(
                  'Saved. Restart the Host, then refresh the inventory.',
                  '已保存。重启 Host 后，返回运行清单刷新状态。',
                )}
              </p>
            )}
            {!filtered.length && <small>{t('No matching user settings', '没有匹配的用户配置')}</small>}
            {filtered.slice(0, limit).map((item) => (
              <div key={item.id} className="resource-row">
                <div className="resource-label">
                  <strong>{item.id}</strong>
                  <small>{item.description}</small>
                </div>
                <small>
                  {item.package && !item.valid
                    ? t('Invalid manifest', '清单无效')
                    : available.includes(item.skillName ?? item.id)
                      ? t('Loaded', '已加载')
                      : t('Not loaded', '未加载')}
                </small>
                {!item.package && (
                  <>
                    <button
                      className="secondary"
                      disabled={busy || !!draft}
                      onClick={() => edit({ action: 'update', item })}
                    >
                      {update}
                    </button>
                    <button
                      className="secondary"
                      disabled={busy || !!draft}
                      onClick={() => edit({ action: 'remove', item })}
                    >
                      {remove}
                    </button>
                  </>
                )}
              </div>
            ))}
            {limit < filtered.length && (
              <button className="secondary" onClick={() => more(limit + 10)}>
                {t('Show more', '显示更多')}
              </button>
            )}
          </>
        )}
      </div>
      {draft && (
        <aside
          className="extension-editor"
          ref={panel}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              close();
            }
          }}
        >
          <h4>
            {draft.action === 'create'
              ? add
              : (draft.action === 'remove' ? remove : update) + ' · ' + draft.item?.id}
          </h4>
          <form
            className="ext-form"
            onSubmit={(e) => {
              e.preventDefault();
              void run(new FormData(e.currentTarget));
            }}
          >
            <small>{note}</small>
            {draft.action === 'remove' ? (
              <p>
                {t(
                  'Remove this configuration from every workspace using these user settings?',
                  '确认移除所有工作区共用的这项用户配置？',
                )}
              </p>
            ) : (
              <>
                {!draft.item && (
                  <label>
                    {t('Name', '名称')}
                    <input required name="id" maxLength={64} />
                  </label>
                )}
                {draft.item && (
                  <small>
                    {t(
                      'This replaces the existing configuration. Enter the full new values.',
                      '将覆盖原有配置，请填写完整的新内容。',
                    )}
                  </small>
                )}
                <label>
                  {t('Description', '描述')}
                  <input name="description" defaultValue={draft.item?.description} required maxLength={500} />
                </label>
                <label>
                  {t('Instructions (Markdown)', '指令（Markdown）')}
                  <textarea
                    aria-label={t('Instructions (Markdown)', '指令（Markdown）')}
                    name="instructions"
                    required
                    rows={8}
                    maxLength={60000}
                  />
                </label>
                <label>
                  {t('Import Markdown instructions', '导入 Markdown 指令')}
                  <input
                    type="file"
                    accept=".md,text/markdown"
                    onChange={async (e) => {
                      const input = e.currentTarget;
                      const file = input.files?.[0];
                      const form = input.form;
                      if (!file || !form) return;
                      try {
                        if (file.size > 65536) throw Error();
                        const content = new TextDecoder('utf-8', { fatal: true })
                          .decode(await file.arrayBuffer())
                          .replaceAll('\r\n', '\n');
                        if (!form.isConnected) return;
                        const header = content.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
                        const body = content.slice(header?.[0].length ?? 0);
                        if (!body.trim() || body.length > 60000) throw Error();
                        const target = form.elements.namedItem('instructions') as HTMLTextAreaElement;
                        target.value = body;
                        for (const [name, key] of [
                          ['id', 'name'],
                          ['description', 'description'],
                        ] as const) {
                          const field = form.elements.namedItem(name) as HTMLInputElement | null;
                          const value = header?.[1]
                            ?.split('\n')
                            .find((line) => line.startsWith(key + ':'))
                            ?.slice(key.length + 1)
                            .trim();
                          if (field && value && !field.value) field.value = value.replace(/^["']|["']$/g, '');
                        }
                        fail(false);
                      } catch {
                        fail(true);
                      }
                    }}
                  />
                </label>
                <small>
                  {t(
                    'Only the name, description and text are imported. Review before saving.',
                    '只导入名称、描述和正文。请核对后保存。',
                  )}
                </small>
              </>
            )}
            {problem && error}
            <div className="resource-tools">
              <button className="secondary" type="button" disabled={busy} onClick={close}>
                {t('Cancel', '取消')}
              </button>
              <button className="primary" disabled={busy}>
                {draft.action === 'remove' ? t('Confirm removal', '确认移除') : t('Save', '保存')}
              </button>
            </div>
          </form>
        </aside>
      )}
    </div>
  );
}
