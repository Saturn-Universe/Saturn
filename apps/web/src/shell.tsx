import type { ReactNode } from 'react';
import { Sidebar } from './sidebar.js';
import { useLocale } from './locale.js';
import { useUI } from './store.js';

export type ModeWorkspace = {
  navigation: ReactNode;
  content: ReactNode;
  inspector?: ReactNode;
};

/** The host shell owns global actions. Modes only supply their own workspace slots. */
export function Shell({
  brand,
  footer,
  title,
  actions,
  workspace,
  modeRef,
  taskDesk,
}: {
  brand: ReactNode;
  footer: ReactNode;
  title: ReactNode;
  actions: ReactNode;
  workspace: ModeWorkspace;
  taskDesk: boolean;
  modeRef: string | undefined;
}) {
  const { t } = useLocale();
  const { menu, setMenu } = useUI();
  return (
    <div className="app-shell" data-mode={modeRef} data-task-desk={taskDesk}>
      <Sidebar>
        {brand}
        <div className="rail-navigation">{workspace.navigation}</div>
        {footer}
      </Sidebar>
      <main className="main">
        <header className="toolbar">
          <button
            className="icon-button mobile-menu"
            aria-label={t('Open navigation', '打开导航')}
            aria-haspopup="dialog"
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
          >
            <svg
              width="19"
              height="19"
              viewBox="0 0 20 20"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
            >
              <path d="M2 4h16M2 10h16M2 16h16" />
            </svg>
          </button>
          <div className="toolbar-title">{title}</div>
          <div className="toolbar-actions">{actions}</div>
        </header>
        {workspace.content}
      </main>
      {workspace.inspector}
    </div>
  );
}
