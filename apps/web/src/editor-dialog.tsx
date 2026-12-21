import * as Dialog from '@radix-ui/react-dialog';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useLocale } from './locale.js';

export function EditorDialog({
  title,
  close,
  children,
  busy = false,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  busy?: boolean;
}) {
  const { t } = useLocale();
  const anchor = useRef<HTMLSpanElement>(null);
  const [container, mount] = useState<HTMLElement>();
  const [trigger] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  // Keep nested editors in the top layer of a native settings dialog.
  useLayoutEffect(() => mount(anchor.current?.closest('dialog') ?? document.body), []);
  return (
    <>
      <span hidden ref={anchor} />
      {container && (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!busy && !open) close();
          }}
        >
          <Dialog.Portal container={container}>
            <Dialog.Overlay className="editor-shade" />
            <Dialog.Content
              className="editor-dialog"
              aria-describedby={undefined}
              onEscapeKeyDown={(e) => {
                if (busy || document.querySelector('.editor-dialog [aria-expanded=true]')) e.preventDefault();
              }}
              onOpenAutoFocus={(e) => {
                const target = e.currentTarget as HTMLElement;
                const field = target.querySelector<HTMLElement>(
                  'input:not([type=hidden],[readonly],[disabled],[type=checkbox]),textarea,button[data-cancel]',
                );
                if (field) {
                  e.preventDefault();
                  field.focus({ preventScroll: true });
                }
              }}
              onCloseAutoFocus={(e) => {
                e.preventDefault();
                trigger?.focus({ preventScroll: true });
              }}
            >
              <header>
                <Dialog.Title>{title}</Dialog.Title>
                <Dialog.Close
                  disabled={busy}
                  aria-label={t('Close dialog', '关闭弹窗')}
                  className="icon-button"
                >
                  ×
                </Dialog.Close>
              </header>
              <div className="editor-content">{children}</div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  );
}
