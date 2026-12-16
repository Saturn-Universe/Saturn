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

export function NavigationItem({
  current,
  label,
  onSelect,
}: {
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
      {label}
    </button>
  );
}
