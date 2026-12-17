import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocale } from './locale.js';
import './controls.css';

type Option = { value: string; label: string; disabled?: boolean };
type ChoiceProps = {
  label: string;
  options: readonly Option[];
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  name?: string;
  disabled?: boolean;
  searchable?: boolean;
  className?: string;
};

export function Menu({
  label,
  trigger,
  items,
}: {
  label: string;
  trigger: ReactNode;
  items: readonly { label: string; onSelect: () => void; disabled?: boolean }[];
}) {
  return (
    <Picker
      label={label}
      menu
      trigger={trigger}
      searchable={false}
      options={items.map((item, index) => ({
        value: String(index),
        label: item.label,
        disabled: !!item.disabled,
      }))}
      onChange={(key) => items[Number(key)]?.onSelect()}
    />
  );
}

export function SearchSelect(props: ChoiceProps) {
  return <Picker {...props} />;
}

function Picker({
  label,
  options,
  value,
  defaultValue,
  onChange,
  name,
  disabled = false,
  searchable = options.length > 6,
  className = '',
  menu = false,
  trigger,
}: ChoiceProps & { menu?: boolean; trigger?: ReactNode }) {
  const { t } = useLocale();
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [local, setLocal] = useState(defaultValue);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<string>();
  const selected = menu
    ? undefined
    : (options.find((o) => o.value === (value ?? local)) ?? options.find((o) => !o.disabled));
  const normalized = query.trim().toLocaleLowerCase();
  const visible = normalized
    ? options.filter((o) => o.label.toLocaleLowerCase().includes(normalized))
    : options;
  const choices = visible.filter((o) => !o.disabled);
  const current = choices.find((o) => o.value === active) ?? choices[0];
  const role = menu ? 'menu' : 'listbox';
  function begin(last = false) {
    setQuery('');
    setActive(last ? options.filter((o) => !o.disabled).at(-1)?.value : selected?.value);
    setOpen(true);
  }
  function close() {
    setOpen(false);
    anchor.current?.focus({ preventScroll: true });
  }
  function choose(o: Option) {
    if (o.disabled) return;
    close();
    setLocal(o.value);
    if (menu || o.value !== selected?.value) onChange?.(o.value);
  }
  useLayoutEffect(() => {
    const b = anchor.current,
      p = popup.current;
    if (!open || !b || !p) return;
    p.showPopover();
    const position = () => {
      const r = b.getBoundingClientRect();
      const width = Math.min(innerWidth - 16, Math.max(r.width, menu ? 170 : 228));
      const below = innerHeight - r.bottom - 14,
        above = r.top - 14;
      const up = below < Math.min(310, p.scrollHeight + 2) && above > below;
      Object.assign(p.style, {
        width: width + 'px',
        maxHeight: Math.max(0, Math.min(310, up ? above : below)) + 'px',
        left: Math.max(8, Math.min(innerWidth - width - 8, r.left)) + 'px',
        top: up ? 'auto' : r.bottom + 6 + 'px',
        bottom: up ? innerHeight - r.top + 6 + 'px' : 'auto',
      });
    };
    position();
    (p.querySelector('input') ?? p).focus({ preventScroll: true });
    const leave = (e: Event) => {
      if (!p.contains(e.target as Node) && !b.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    document.addEventListener('pointerdown', leave, true);
    document.addEventListener('focusin', leave, true);
    return () => {
      window.removeEventListener('resize', position);
      document.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', leave, true);
      document.removeEventListener('focusin', leave, true);
      if (p.matches(':popover-open')) p.hidePopover();
    };
  }, [open, menu]);
  useLayoutEffect(() => {
    const p = popup.current,
      el = p?.querySelector<HTMLElement>('[data-active=true]');
    if (p && el) {
      const list = el.parentElement!;
      if (el.offsetTop < list.scrollTop) list.scrollTop = el.offsetTop;
      else if (el.offsetTop + el.offsetHeight > list.scrollTop + list.clientHeight)
        list.scrollTop = el.offsetTop + el.offsetHeight - list.clientHeight;
    }
  }, [open, current?.value, query]);
  const marked = current ? id + '-' + visible.indexOf(current) : undefined;
  return (
    <>
      {name && <input type="hidden" name={name} value={selected?.value ?? ''} disabled={disabled} />}
      <button
        ref={anchor}
        type="button"
        className={(menu ? 'sc-menu' : 'sc-choice') + ' ' + className}
        disabled={disabled || !options.length}
        aria-label={menu ? label : label + ' · ' + (selected?.label ?? '')}
        title={menu ? label : selected?.label}
        aria-haspopup={role}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : begin())}
        onKeyDown={(e) => {
          if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
            e.preventDefault();
            begin(e.key === 'ArrowUp');
          }
        }}
      >
        {menu ? (
          trigger
        ) : (
          <>
            <span>{selected?.label ?? t('Select', '请选择')}</span>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
              <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </>
        )}
      </button>
      {open && (
        <div
          popover="manual"
          ref={popup}
          className="sc-pop"
          role={searchable ? 'presentation' : role}
          id={searchable ? undefined : id}
          aria-label={searchable ? undefined : label}
          aria-activedescendant={searchable ? undefined : marked}
          tabIndex={-1}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            const key = e.key;
            if (key === 'Tab') {
              close();
              return;
            }
            if (
              !['Escape', 'Enter', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key) &&
              !(key === ' ' && !searchable)
            )
              return;
            e.preventDefault();
            e.stopPropagation();
            if (key === 'Escape') {
              close();
              return;
            }
            if (!current) return;
            if (key === 'Enter' || key === ' ') {
              choose(current);
              return;
            }
            const i =
              key === 'Home'
                ? 0
                : key === 'End'
                  ? choices.length - 1
                  : (choices.indexOf(current) + (key === 'ArrowUp' ? -1 : 1) + choices.length) %
                    choices.length;
            setActive(choices[i]?.value);
          }}
        >
          {searchable && (
            <input
              role="combobox"
              aria-label={label}
              aria-expanded
              aria-controls={id}
              aria-autocomplete="list"
              aria-activedescendant={marked}
              type="search"
              placeholder={t('Search…', '搜索…')}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(undefined);
              }}
            />
          )}
          <div
            className="sc-options"
            role={searchable ? role : 'presentation'}
            aria-label={searchable ? label : undefined}
            id={searchable ? id : undefined}
          >
            {visible.map((o, i) => (
              <button
                type="button"
                role={menu ? 'menuitem' : 'option'}
                key={o.value}
                id={id + '-' + i}
                tabIndex={-1}
                aria-selected={menu ? undefined : o === selected}
                data-active={o === current}
                disabled={o.disabled}
                onMouseMove={() => {
                  if (!o.disabled && current !== o) setActive(o.value);
                }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(o)}
              >
                <span>{o.label}</span>
                {o === selected && <span aria-hidden="true">✓</span>}
              </button>
            ))}
            {!visible.length && <p role="status">{t('No matches', '没有匹配项')}</p>}
          </div>
        </div>
      )}
    </>
  );
}

export function Dialog({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const { t } = useLocale();
  const ref = useRef<HTMLDialogElement>(null),
    id = useId();
  useLayoutEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="sc-dialog"
      aria-labelledby={id}
      onCancel={(event) => {
        event.stopPropagation();
        event.preventDefault();
        close();
      }}
    >
      <header>
        <h2 id={id}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label={t('Close dialog', '关闭弹窗')}
          onClick={close}
        >
          ×
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function Tabs<T extends string>({
  items,
  label,
  value,
  onChange,
}: {
  items: readonly { value: T; label: string; modeView?: string }[];
  label: string;
  value: T;
  onChange: (value: T) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  // Fresh item arrays from streaming updates should not reset a user's horizontal scroll.
  const layout = JSON.stringify(items.map(({ value, label }) => [value, label]));
  useLayoutEffect(() => {
    const el = root.current!;
    const tab = el.querySelector<HTMLElement>('[aria-selected=true]');
    if (!tab) return;
    const edges = () => {
      el.toggleAttribute('data-before', el.scrollLeft > 1);
      el.toggleAttribute('data-after', el.scrollWidth - el.scrollLeft - el.clientWidth > 1);
    };
    const align = () => {
      if (!tab.offsetWidth) return;
      el.style.setProperty('--sc-x', tab.offsetLeft + 'px');
      el.style.setProperty('--sc-w', String(tab.offsetWidth));
      if (tab.offsetLeft < el.scrollLeft + 10) el.scrollLeft = tab.offsetLeft - 10;
      else if (tab.offsetLeft + tab.offsetWidth > el.scrollLeft + el.clientWidth - 10)
        el.scrollLeft = tab.offsetLeft + tab.offsetWidth - el.clientWidth + 10;
      edges();

      // A nested dialog may first render hidden. Animate only after the first visible measurement.
      if (tab.offsetWidth && !el.dataset.ready) {
        getComputedStyle(el, '::after').getPropertyValue('width');
        el.dataset.ready = 'true';
      }
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(el);
    el.querySelectorAll('button').forEach((b) => observer.observe(b));
    el.addEventListener('scroll', edges, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener('scroll', edges);
    };
  }, [layout, value]);
  return (
    <div className="sc-tabs" role="tablist" aria-label={label} ref={root}>
      {items.map((item, i) => (
        <button
          type="button"
          role="tab"
          data-mode-view={item.modeView}
          key={item.value}
          tabIndex={value === item.value ? 0 : -1}
          aria-selected={value === item.value}
          onClick={() => {
            if (item.value !== value) onChange(item.value);
          }}
          onKeyDown={(e) => {
            if (!['Home', 'End', 'ArrowRight', 'ArrowLeft'].includes(e.key)) return;
            e.preventDefault();
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? items.length - 1
                  : (i + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
            const b = root.current!.querySelectorAll('button')[next];
            b?.focus({ preventScroll: true });
            b?.click();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
