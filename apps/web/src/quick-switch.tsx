import { useId, useRef, useState } from 'react';
import { Dialog } from './controls.js';
import { useLocale } from './locale.js';
type Action = { title: string; hint?: string; run: () => void };
export function QuickSwitch({ actions, close }: { actions: Action[]; close: () => void }) {
  const { t } = useLocale();
  const [query, search] = useState('');
  const [index, move] = useState(0);
  const prefix = useId();
  const list = useRef<HTMLDivElement>(null);
  const matches = actions.filter((a) =>
    (a.title + ' ' + (a.hint ?? '')).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const active = Math.min(index, matches.length - 1);
  function run(a: Action) {
    close();
    a.run();
  }
  return (
    <Dialog title={t('Quick switch', '快速切换')} close={close}>
      <input
        autoFocus
        role="combobox"
        className="quick-query"
        aria-label={t('Find actions or sessions', '搜索操作或会话')}
        placeholder={t('Search settings and loaded sessions…', '搜索设置与已加载的会话…')}
        aria-expanded="true"
        aria-controls={prefix}
        aria-activedescendant={active >= 0 ? prefix + active : undefined}
        value={query}
        onChange={(e) => {
          search(e.target.value);
          move(0);
          if (list.current) list.current.scrollTop = 0;
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || !matches.length) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            run(matches[active]!);
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
            move(next);
            list.current?.children[next]?.scrollIntoView({ block: 'nearest' });
          }
        }}
      />
      <div
        className="quick-results"
        id={prefix}
        ref={list}
        role="listbox"
        aria-label={t('Results', '搜索结果')}
      >
        {matches.map((a, i) => (
          <button
            role="option"
            aria-selected={active === i}
            key={i}
            type="button"
            id={prefix + i}
            tabIndex={-1}
            onPointerMove={() => move(i)}
            onClick={() => run(a)}
          >
            <span>{a.title}</span>
            <small>{a.hint ?? '↵'}</small>
          </button>
        ))}
      </div>
      {!matches.length && (
        <p role="status">{t('No matching actions or loaded sessions', '没有匹配的操作或已加载会话')}</p>
      )}
    </Dialog>
  );
}
