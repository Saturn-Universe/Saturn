import { useState } from 'react';
import { ModeList, rememberSessionMode, type ModeProps } from './modes.js';
import { RequestError, type Identity } from './api.js';
import { Dialog, SearchSelect } from './controls.js';
import { useLocale } from './locale.js';
import { ProviderManager } from './providers.js';
import type { Preferences } from './preferences.js';

export function ModelSettings({
  prefs,
  member,
  root,
  loading,
  error,
  onRetry,
  onAdmin,
}: {
  prefs: Preferences;
  member: Identity | undefined;
  root: string;
  loading: boolean;
  error: string;
  onRetry: () => void;
  onAdmin: () => void;
}) {
  const { t } = useLocale();
  const { models, defaults } = prefs;
  const labels: Record<string, string> = {
    minimal: t('Minimal', '最低'),
    low: t('Low', '低'),
    medium: t('Medium', '中'),
    high: t('High', '高'),
    xhigh: t('Extra high', '极高'),
    max: t('Maximum', '最高'),
  };
  return (
    <>
      <section className="model-defaults">
        {loading ? (
          <p role="status">{t('Loading models…', '正在加载模型…')}</p>
        ) : error ? (
          <p role="alert">
            {t('Models unavailable.', '暂时无法获取模型。')}{' '}
            <button className="secondary" onClick={onRetry}>
              {t('Retry', '重试')}
            </button>
          </p>
        ) : models.length === 0 ? (
          <p role="status">
            {t('No assigned models. Contact your administrator.', '尚未分配模型，请联系管理员。')}
          </p>
        ) : (
          <>
            {defaults.missing && (
              <p role="status">
                {t(
                  'The saved model is unavailable. Choose a replacement.',
                  '已保存的模型不可用，请重新选择。',
                )}{' '}
                <button className="secondary" onClick={() => prefs.chooseModel(defaults.model, '')}>
                  {t('Reset model', '重置模型')}
                </button>
              </p>
            )}
            <div className="preference-line">
              <div>
                <b>{t('Default model', '默认模型')}</b>
                <small>
                  {t('For new chats in this workspace on this browser', '用于当前浏览器、当前工作区的新对话')}
                </small>
              </div>
              <SearchSelect
                label={t('Default model', '默认模型')}
                searchable
                value={defaults.model}
                options={models}
                disabled={member?.role === 'viewer'}
                onChange={(value) => prefs.chooseModel(value, '')}
              />
            </div>
            <div className="preference-line">
              <div>
                <b>{t('Reasoning effort', '推理强度')}</b>
                <small>{t('Override in the composer', '可在消息输入框临时切换')}</small>
              </div>
              {defaults.efforts.length ? (
                <SearchSelect
                  label={t('Reasoning effort', '推理强度')}
                  value={defaults.effort}
                  options={[
                    { value: '', label: t('Model default', '模型默认') },
                    ...defaults.efforts.map((value) => ({ value, label: labels[value] ?? value })),
                  ]}
                  onChange={(value) => prefs.chooseEffort(value, '')}
                />
              ) : (
                <small>
                  {member
                    ? t('Managed by your organization', '由组织管理')
                    : t('Uses model default', '当前模型使用默认强度')}
                </small>
              )}
            </div>
          </>
        )}
      </section>
      <ProviderManager root={root} member={member} onAdmin={onAdmin} onRefresh={onRetry} />
    </>
  );
}

export function SessionModeDialog({
  current,
  controls,
  disabled,
  close,
  apply,
}: {
  current: string;
  controls: ModeProps;
  disabled: boolean;
  close: () => void;
  apply: (ref: string) => Promise<void>;
}) {
  const { t } = useLocale();
  const [next, choose] = useState(current);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  return (
    <Dialog title={t('Change this session’s Mode', '切换当前会话的 Mode')} close={close}>
      <div className="session-mode-dialog">
        <p>
          {t(
            'This conversation will move to the selected mode. You’ll continue there.',
            '当前会话将移入所选 Mode，并在该 Mode 下继续对话。',
          )}
        </p>
        <ModeList
          {...controls}
          quick
          session
          value={next}
          onChange={choose}
          disabled={disabled || pending || controls.disabled}
        />
        <small className="muted">
          {t('Selected', '已选择')} · {next}
        </small>
        {error && <p role="alert">{error}</p>}
        <div>
          <button className="secondary" onClick={close}>
            {t('Cancel', '取消')}
          </button>
          <button
            className="primary"
            disabled={
              disabled ||
              pending ||
              next === current ||
              controls.disabled ||
              !controls.modes.some((m) => m.ref === next)
            }
            onClick={async () => {
              setPending(true);
              setError('');
              try {
                await apply(next);
                rememberSessionMode(controls.scope, next);
              } catch (reason) {
                setError(
                  reason instanceof RequestError
                    ? reason.code === 'SESSION_BUSY'
                      ? t('Wait for this run to finish before switching.', '请等当前任务结束后再切换。')
                      : reason.code + (reason.message === reason.code ? '' : ' · ' + reason.message)
                    : t('Unable to change Mode. Check the connection.', '切换失败，请检查连接。'),
                );
              } finally {
                setPending(false);
              }
            }}
          >
            {t('Apply to this chat', '应用到当前会话')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
