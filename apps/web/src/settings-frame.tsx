import type { ReactNode } from 'react';
import { useReading } from './reading.js';
import { useLocale } from './locale.js';
import { Tabs } from './controls.js';

const icons = [
  'M12 2a10 10 0 0 0 0 20c3 0 4-2 3-4s0-4 2-4h2c5 0 4-12-7-12Z M6 12h1m1-5h1m4-1h1m3 3h1',
  'M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3',
  'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  'M2 5h20v14H2zM5 9h1m3 0h1m3 0h1m3 0h1M5 12h1m3 0h1m3 0h1m3 0h1M8 16h8',
  'M2 5h8l3 3h9v12H2z',
];
function Icon({ path }: { path: string }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}
export function SettingsFrame({
  section,
  setSection,
  brand,
  close,
  children,
}: {
  section: string;
  setSection: (s: string) => void;
  brand: ReactNode;
  close: () => void;
  children: ReactNode;
}) {
  const { t } = useLocale();
  const items = [
    { value: 'general', label: t('Appearance', '外观与体验') },
    { value: 'models', label: t('Model services', '模型服务') },
    { value: 'modes', label: t('Modes', 'Mode 区') },
    { value: 'keys', label: t('Shortcuts', '快捷键') },
    { value: 'workspace', label: t('Workspace', '工作区') },
  ];
  const index = items.findIndex((v) => v.value === section);
  return (
    <div className="preferences">
      <div className="settings-nav">
        {brand}
        <button className="settings-return" onClick={close}>
          <Icon path="M19 12H5m6-6-6 6 6 6" />
          {t('Back to workspace', '返回工作区')}
        </button>
        <b>{t('Settings', '设置')}</b>
        <div
          className="settings-links"
          onKeyDown={(e) => {
            if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
            e.preventDefault();
            const next = (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
            e.currentTarget.querySelectorAll('button')[next]?.focus();
            setSection(items[next]!.value);
          }}
        >
          <Tabs label={t('Preferences', '偏好设置')} items={items} value={section} onChange={setSection} />
          <div className="settings-icons">
            {icons.map((path, i) => (
              <span key={path} data-active={index === i}>
                <Icon path={path} />
              </span>
            ))}
          </div>
        </div>
      </div>
      <div className="settings-content" key={section}>
        <div className="settings-spread" data-page={section}>
          <div className="settings-heading">
            <div>
              <small>SETTINGS　/　0{index + 1}</small>
              <h2>{items[index]?.label}</h2>
            </div>
            <button aria-label={t('Close dialog', '关闭弹窗')} onClick={close}>
              {section === 'general' && <Icon path="M6 6l12 12M6 18 18 6" />}
              {t('Done', '完成')}
            </button>
          </div>
          {children}
        </div>
      </div>
    </div>
  );
}
export function Appearance({ theme, toggleTheme }: { theme: string; toggleTheme: () => void }) {
  const { t } = useLocale(),
    prefs = useReading();
  return (
    <>
      <p className="settings-intro">
        {t(
          'Choose your theme and reading preferences. Changes apply immediately.',
          '选择工作区的主题和阅读偏好。更改会立即显示。',
        )}
      </p>
      <div className="theme-grid">
        {(['obsidian', 'ivory'] as const).map((name) => (
          <button
            key={name}
            aria-pressed={theme === name}
            onClick={() => {
              if (theme !== name) toggleTheme();
            }}
          >
            <span className={'theme-sample ' + name} aria-hidden="true">
              <span>
                <i />
                <i />
                <i />
              </span>
              <span>
                <i />
                <i />
                <i />
                <i />
                <i />
              </span>
            </span>
            <span className="theme-name">
              <Icon
                path={
                  name === 'ivory'
                    ? 'M17 12a5 5 0 1 0-10 0 5 5 0 1 0 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2'
                    : 'M21 14A9 9 0 0 1 10 3a9 9 0 1 0 11 11z'
                }
              />
              {name === 'ivory' ? t('Warm Ivory', '暖象牙') : t('Obsidian', '黑曜石')}
              <Icon
                path={'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0' + (theme === name ? 'M8 12l3 3 5-6' : '')}
              />
            </span>
          </button>
        ))}
      </div>
      <div className="preference-line">
        <div>
          <b>{t('Text size', '正文字号')}</b>
          <small>{t('Adjust conversation text', '调整对话正文字号')}</small>
        </div>
        <div className="reading-options">
          {(['small', 'normal', 'large'] as const).map((size, i) => (
            <button
              key={size}
              aria-pressed={prefs.size === size}
              onClick={() => useReading.setState({ size })}
            >
              {[t('Small', '小'), t('Default', '标准'), t('Large', '大')][i]}
            </button>
          ))}
        </div>
      </div>
      {(['reduced', 'starters'] as const).map((key, i) => {
        const label = i ? t('New chat suggestions', '新对话建议') : t('Reduce motion', '减少动态效果');
        return (
          <div key={key} className="preference-line">
            <div>
              <b>{label}</b>
              <small>
                {i
                  ? t('Show example prompts', '展示可以直接使用的示例')
                  : t('Disable transitions and pause orbits', '关闭转场与星轨运动')}
              </small>
            </div>
            <button
              role="switch"
              aria-label={label}
              aria-checked={prefs[key]}
              onClick={() => useReading.setState({ [key]: !prefs[key] })}
            />
          </div>
        );
      })}
    </>
  );
}
