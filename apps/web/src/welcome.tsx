import dark from '../../../docs/assets/saturn-wordmark-dark.png';
import light from '../../../docs/assets/saturn-wordmark-light.png';
import { useLocale } from './locale.js';
import { useUI } from './store.js';

export function Welcome({ root, suggest }: { root: string; suggest: ((text: string) => void) | undefined }) {
  const theme = useUI((ui) => ui.theme);
  const { t } = useLocale();
  const examples = [
    t('Summarize this week’s changes', '整理本周更新'),
    t('Plan the next steps', '梳理下一步计划'),
    t('Draft a reply', '起草一封回信'),
  ];
  const symbols = [
    'M4 6h10v13H4z M8 3h9v12',
    'M3 6l2 2 3-4M11 6h6M3 14l2 2 3-4M11 14h6',
    'M2 4h16v12H2z M2 5l8 6 8-6',
  ];
  return (
    <>
      <img
        className="saturn-wordmark"
        width="840"
        height="588"
        src={theme === 'ivory' ? light : dark}
        alt="Saturn"
      />
      <h1>{t('What are we working on?', '今天想做点什么？')}</h1>
      {root && (
        <small title={root}>
          {t('Workspace', '工作区')} · {root.split(/[\\/]/).filter(Boolean).at(-1) || root}
        </small>
      )}
      {suggest && (
        <div className="starters">
          {examples.map((text, i) => (
            <button key={text} onClick={() => suggest(text)}>
              <svg
                width="17"
                height="17"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d={symbols[i]} />
              </svg>
              {text}
              <span aria-hidden="true">↖</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
