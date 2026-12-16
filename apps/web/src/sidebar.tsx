import { useLocale } from './locale.js';
import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useUI } from './store.js';

const compact = window.matchMedia('(max-width: 620px)');

/** Keep the rail mounted on desktop. Use native focus containment on small screens. */
export function Sidebar({ children }: { children: ReactNode }) {
  const { t } = useLocale();
  const { menu, setMenu } = useUI();
  const [mobile, setMobile] = useState(compact.matches);
  const drawer = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const update = () => {
      setMobile(compact.matches);
      setMenu(false);
    };
    compact.addEventListener('change', update);
    return () => compact.removeEventListener('change', update);
  }, [setMenu]);
  useLayoutEffect(() => {
    const dialog = drawer.current;
    if (!dialog || !menu) return;
    dialog.showModal();
    return () => dialog.close();
  }, [menu, mobile]);
  const rail = (
    <aside className="sidebar" aria-label={t('Workspace navigation', '工作区导航')}>
      {children}
    </aside>
  );
  if (!mobile) return rail;
  return (
    <dialog
      ref={drawer}
      className="navigation-drawer"
      aria-label={t('Navigation', '导航')}
      onCancel={() => setMenu(false)}
      onClick={(event) => {
        if (event.target === event.currentTarget) setMenu(false);
      }}
    >
      <button
        type="button"
        className="icon-button close-navigation"
        aria-label={t('Close navigation', '关闭导航')}
        onClick={() => setMenu(false)}
      >
        ×
      </button>
      {rail}
    </dialog>
  );
}

const symbols = {
  knowledge: 'M2 4Q6 2 10 5Q14 2 18 4V16Q14 14 10 17Q6 14 2 16Z M10 5V17',
  skills: 'M3 3H9V9H3Z M12 3H17V8H12Z M3 12H8V17H3Z M11 11H17V17H11Z',
  mcp: 'M5 7H15V10A5 5 0 0 1 5 10Z M7 3V7 M13 3V7 M10 15V18',
  queue: 'M2 10H6L9 3L12 17L15 10H18',
  files: 'M2 5H8L10 7H18V16H2Z',
  usage: 'M3 17V10 M9 17V4 M15 17V7',

  tasks: 'M4 4h12v12H4z M7 10l2 2 4-5',
  resources: 'M2.5 6 10 2l7.5 4L10 10z M2.5 10 10 14l7.5-4 M2.5 14 10 18l7.5-4',
  organization:
    'M2 17v-1a5 5 0 0110 0v1 M10 6a3 3 0 11-6 0 3 3 0 016 0 M13 3a3 3 0 010 6 M14 11a5 5 0 014 5v1',
  workspace: 'M2.5 3.5h15v13h-15z M7 4v12 M7 8h10',
};
export function NavigationItem({
  icon,
  current,
  label,
  onSelect,
}: {
  icon?: keyof typeof symbols;
  current: boolean;
  label: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className="navigation-item"
      aria-current={current ? 'page' : undefined}
      title={label}
      onClick={onSelect}
    >
      {icon && (
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d={symbols[icon]} />
        </svg>
      )}
      {label}
    </button>
  );
}
