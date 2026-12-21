import { useEffect, useRef, useState } from 'react';
import {
  Theme,
  Flex,
  Text,
  TextField,
  Button,
  IconButton,
  Table,
  Badge,
  Dialog,
  AlertDialog,
  Callout,
  Box,
} from '@radix-ui/themes';
import {
  MagnifyingGlassIcon,
  PlusIcon,
  ReloadIcon,
  TrashIcon,
  Pencil1Icon,
  MixerHorizontalIcon,
} from '@radix-ui/react-icons';
import '@radix-ui/themes/styles.css';
import { request, rpc, type HostInfo } from './api.js';
import { useLocale } from './locale.js';
import { useUI } from './store.js';

type Config = { id: string; origin: string; timeout: number; revision: string };
type Draft = { action: 'create' } | { action: 'update' | 'remove'; item: Config };
const endpoint = '/api/local/extensions';
function validUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

export function McpServices({ host, root }: { host: HostInfo; root: string }) {
  const { t } = useLocale();
  const theme = useUI((s) => s.theme);
  const [snapshot, setSnapshot] = useState<HostInfo>();
  const [configs, setConfigs] = useState<Config[]>([]);
  const [query, search] = useState('');
  const [draft, edit] = useState<Draft>();
  const [busy, wait] = useState(false);
  const [notice, notify] = useState('');
  const [failure, fail] = useState('');
  const [invalid, warn] = useState('');
  const section = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const pending = useRef(new Set<string>());
  const generation = useRef(0);
  const add = t('Add server', '添加服务'),
    refresh = t('Refresh Host status', '刷新服务状态'),
    remove = t('Remove', '移除'),
    replace = t('Replace', '替换'),
    cancel = t('Cancel', '取消');
  const statuses: Record<string, string> = {
    ready: t('Ready', '就绪'),
    unavailable: t('Unavailable', '不可用'),
    auth_required: t('Sign-in required', '需要登录'),
    trust_required: t('Trust required', '需要信任'),
    pending_trust: t('Pending trust', '等待信任'),
  };
  async function load(refreshHost = false) {
    const ticket = ++generation.current;
    wait(true);
    fail('');
    try {
      const result = await request<{ items: Config[] }>(endpoint, 'POST', { kind: 'mcp', action: 'list' });
      if (ticket !== generation.current) return;
      setConfigs(result.items ?? []);
      if (refreshHost) {
        const fresh = await rpc<HostInfo>({ type: 'host.status' }, { workspaceRoot: root });
        if (ticket !== generation.current) return;
        setSnapshot(fresh.result);
        notify(t('Updated', '已刷新'));
      }
    } catch {
      if (ticket === generation.current)
        fail(t('Could not refresh services. Try again.', '服务清单刷新失败，请重试。'));
    } finally {
      if (ticket === generation.current) wait(false);
    }
  }
  useEffect(() => {
    void load();
    return () => {
      generation.current++;
    };
  }, []);
  function open(value: Draft, button: HTMLElement) {
    trigger.current = button;
    warn('');
    edit(value);
  }
  const item = draft && draft.action !== 'create' ? draft.item : undefined;
  const container = section.current?.closest('dialog') ?? document.body;
  function restore(event: Event) {
    event.preventDefault();
    (trigger.current?.isConnected ? trigger.current : section.current?.querySelector('button'))?.focus();
  }
  async function save(form?: FormData) {
    if (!draft || busy) return;
    const id = item?.id ?? String(form?.get('id') ?? '').trim();
    const url = String(form?.get('url') ?? '').trim();
    if (form && !validUrl(url)) {
      warn(
        t(
          'Use HTTPS or local HTTP without credentials, query or fragment.',
          '请使用 HTTPS 或本机 HTTP 地址，去掉登录信息、查询参数和片段。',
        ),
      );
      return;
    }
    wait(true);
    warn('');
    try {
      await request(endpoint, 'POST', {
        kind: 'mcp',
        action: draft.action,
        id,
        ...(item ? { revision: item.revision } : {}),
        ...(form ? { url, timeout: String(Math.round(Number(form.get('seconds')) * 1000)) } : {}),
      });
      pending.current.add(id);
      edit(undefined);
      search('');
      notify(
        t(
          'Saved. Restart the Host after active runs finish to apply changes.',
          '已保存。请在任务结束后重启 Host，使配置生效。',
        ),
      );
      await load();
    } catch {
      warn(
        t(
          'Could not save. Check the name or refresh if the configuration changed.',
          '保存失败，请检查名称是否重复。配置有变化时，请刷新后再试。',
        ),
      );
      wait(false);
    }
  }
  const running = new Map((snapshot ?? host).mcpServers?.map((s) => [s.id, s]));
  const settings = new Map(configs.map((s) => [s.id, s]));
  const ids = [...new Set([...running.keys(), ...settings.keys()])];
  const rows = ids.filter((id) =>
    [id, settings.get(id)?.origin, running.get(id)?.transport]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  const problem = invalid && (
    <Callout.Root color="red" role="alert">
      <Callout.Text>{invalid}</Callout.Text>
    </Callout.Root>
  );
  return (
    <Theme
      appearance={theme === 'ivory' ? 'light' : 'dark'}
      accentColor="orange"
      grayColor="sand"
      radius="large"
      hasBackground={false}
      style={{ minHeight: 0 }}
    >
      <Flex ref={section} direction="column" gap="4" maxWidth="1040px" mx="auto" py="3" className="mcp-list">
        <Flex align="center" gap="2" wrap="wrap">
          <Box flexGrow="1" minWidth="130px">
            <TextField.Root
              type="search"
              aria-label={t('Search inventory', '搜索服务')}
              placeholder={t('Search servers or domains', '搜索名称或域名')}
              value={query}
              onChange={(e) => search(e.target.value)}
            >
              <TextField.Slot>
                <MagnifyingGlassIcon />
              </TextField.Slot>
            </TextField.Root>
          </Box>
          <IconButton
            variant="soft"
            color="gray"
            title={refresh}
            aria-label={refresh}
            loading={busy && !draft}
            onClick={() => void load(true)}
          >
            <ReloadIcon />
          </IconButton>
          <Button disabled={busy} onClick={(e) => open({ action: 'create' }, e.currentTarget)}>
            <PlusIcon />
            {add}
          </Button>
        </Flex>
        {(failure || notice) && (
          <Callout.Root color={failure ? 'red' : 'blue'} role={failure ? 'alert' : 'status'}>
            <Callout.Text>{failure || notice}</Callout.Text>
          </Callout.Root>
        )}
        {rows.length ? (
          <Table.Root variant="surface">
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeaderCell>{t('Server', '服务')}</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell>{t('Status', '运行状态')}</Table.ColumnHeaderCell>
                <Table.ColumnHeaderCell justify="end">{t('Settings', '配置')}</Table.ColumnHeaderCell>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {rows.map((id) => {
                const s = running.get(id),
                  config = settings.get(id);
                return (
                  <Table.Row key={id} align="center">
                    <Table.RowHeaderCell>
                      <Text weight="medium" style={{ overflowWrap: 'anywhere' }}>
                        {id}
                      </Text>
                      <Text as="div" size="1" color="gray" style={{ overflowWrap: 'anywhere' }}>
                        {[s?.transport ?? 'HTTP', config?.origin ?? s?.scope].filter(Boolean).join(' · ')}
                      </Text>
                    </Table.RowHeaderCell>
                    <Table.Cell>
                      <Badge
                        color={
                          !s
                            ? 'gray'
                            : s.discovery === 'ready'
                              ? 'green'
                              : s.discovery === 'unavailable'
                                ? 'red'
                                : 'amber'
                        }
                      >
                        {s ? (statuses[s.discovery] ?? s.discovery) : t('Not loaded', '未加载')}
                      </Badge>
                      <Text as="div" size="1" color="gray">
                        {pending.current.has(id)
                          ? t('Restart pending', '待重启')
                          : s
                            ? s.toolCount + t(' tools', ' 个工具')
                            : ''}
                      </Text>
                    </Table.Cell>
                    <Table.Cell justify="end">
                      {config ? (
                        <Flex justify="end" gap="2">
                          <IconButton
                            variant="soft"
                            color="gray"
                            aria-label={replace}
                            title={replace}
                            disabled={busy}
                            onClick={(e) => open({ action: 'update', item: config }, e.currentTarget)}
                          >
                            <Pencil1Icon />
                          </IconButton>
                          <IconButton
                            variant="ghost"
                            color="red"
                            aria-label={remove}
                            title={remove}
                            disabled={busy}
                            onClick={(e) => open({ action: 'remove', item: config }, e.currentTarget)}
                          >
                            <TrashIcon />
                          </IconButton>
                        </Flex>
                      ) : (
                        <Badge color="gray">{t('CLI', 'CLI 管理')}</Badge>
                      )}
                    </Table.Cell>
                  </Table.Row>
                );
              })}
            </Table.Body>
          </Table.Root>
        ) : (
          !busy && (
            <Flex direction="column" gap="2" align="center" py="7">
              <MixerHorizontalIcon width="24" height="24" />
              <Text weight="medium">
                {query ? t('No matches', '未找到匹配的服务') : t('No servers yet', '还没有 MCP 服务')}
              </Text>
              {query ? (
                <Button variant="ghost" onClick={() => search('')}>
                  {t('Clear search', '清空搜索')}
                </Button>
              ) : (
                <Text color="gray" size="2">
                  {t('Add an HTTP endpoint to get started.', '点击「添加服务」连接 HTTP 服务。')}
                </Text>
              )}
            </Flex>
          )
        )}
        <Text size="2" color="gray">
          {t(
            'Manage stdio, authentication and tool permissions with the CLI.',
            'stdio、认证和工具权限请在 CLI 中管理。',
          )}
        </Text>
        <Dialog.Root
          open={!!draft && draft.action !== 'remove'}
          onOpenChange={(v) => {
            if (!v && !busy) edit(undefined);
          }}
        >
          <Dialog.Content maxWidth="460px" container={container} onCloseAutoFocus={restore}>
            <Dialog.Title>{item ? t('Replace endpoint', '替换服务地址') : add}</Dialog.Title>
            <Dialog.Description size="2" color="gray">
              {t(
                'HTTP settings apply to all workspaces after a Host restart.',
                'HTTP 服务配置对所有工作区生效，重启 Host 后加载。',
              )}
            </Dialog.Description>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void save(new FormData(e.currentTarget));
              }}
            >
              <Flex direction="column" gap="4" mt="4">
                <label>
                  <Text as="div" size="2" weight="medium" mb="1">
                    {t('Name', '名称')}
                  </Text>
                  <TextField.Root
                    required
                    name="id"
                    placeholder="my-server"
                    defaultValue={item?.id ?? ''}
                    readOnly={!!item}
                    pattern={'[a-zA-Z0-9_\\-]{1,64}'}
                    title={t(
                      '1–64 letters, digits, underscores or hyphens',
                      '1–64 位英文字母、数字、下划线或连字符',
                    )}
                  />
                </label>
                <label>
                  <Text as="div" size="2" weight="medium" mb="1">
                    {t('Service endpoint', '服务地址')}
                  </Text>
                  <TextField.Root required type="url" name="url" placeholder="https://example.com/mcp" />
                </label>
                {item && (
                  <Text size="1" color="gray">
                    {t('Enter the full replacement URL. Current origin: ', '请填完整的新地址。当前域名为 ')}
                    {item.origin}
                  </Text>
                )}
                <label>
                  <Text as="div" size="2" weight="medium" mb="1">
                    {t('Timeout (seconds)', '超时（秒）')}
                  </Text>
                  <TextField.Root
                    type="number"
                    name="seconds"
                    required
                    min="1"
                    max="120"
                    step="0.001"
                    defaultValue={(item?.timeout ?? 30000) / 1000}
                  />
                </label>
                {problem}
                <Flex gap="3" justify="end">
                  <Dialog.Close>
                    <Button type="button" disabled={busy} color="gray" variant="soft">
                      {cancel}
                    </Button>
                  </Dialog.Close>
                  <Button loading={busy} type="submit">
                    {t('Save', '保存')}
                  </Button>
                </Flex>
              </Flex>
            </form>
          </Dialog.Content>
        </Dialog.Root>
        <AlertDialog.Root
          open={draft?.action === 'remove'}
          onOpenChange={(v) => {
            if (!v && !busy) edit(undefined);
          }}
        >
          <AlertDialog.Content container={container} maxWidth="420px" onCloseAutoFocus={restore}>
            <AlertDialog.Title>
              {remove} {item?.id}?
            </AlertDialog.Title>
            <AlertDialog.Description size="2">
              {t(
                'This removes the configuration from all workspaces after a Host restart.',
                '重启 Host 后，所有工作区都将移除此服务配置。',
              )}
            </AlertDialog.Description>
            {problem}
            <Flex gap="3" justify="end" mt="5">
              <AlertDialog.Cancel>
                <Button disabled={busy} variant="soft" color="gray">
                  {cancel}
                </Button>
              </AlertDialog.Cancel>
              <Button loading={busy} color="red" onClick={() => void save()}>
                {t('Confirm removal', '确认移除')}
              </Button>
            </Flex>
          </AlertDialog.Content>
        </AlertDialog.Root>
      </Flex>
    </Theme>
  );
}
