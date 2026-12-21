import { useLocale } from './locale.js';
import { useUI } from './store.js';

export function Welcome({
  root,
  mode,
  suggest,
}: {
  mode: string | undefined;
  root: string;
  suggest: ((text: string) => void) | undefined;
}) {
  const theme = useUI((ui) => ui.theme);
  const { t } = useLocale();
  const examples = [
    t('Summarize this week’s changes', '总结本周的代码变更'),
    t('Explain this project', '介绍项目结构和启动方式'),
    t('Review my changes', '审查当前改动并建议测试'),
  ];
  const symbols = [
    'M4 6h10v13H4z M8 3h9v12',
    'M2 5h6l2 2h8v10H2z M2 8h16',
    'M8 2a6 6 0 1 0 0 12A6 6 0 1 0 8 2M12 12l6 6M5 8l2 2 4-4',
  ];
  return (
    <>
      <img
        className="saturn-wordmark"
        width="840"
        height="588"
        src={theme === 'ivory' ? '/saturn-wordmark-light.png' : '/saturn-wordmark-dark.png'}
        alt="Saturn"
      />
      <h1>{t('What are we working on?', '今天想做点什么？')}</h1>
      {root && (
        <small title={root}>
          {t('Workspace', '工作区')} · {root.split(/[\\/]/).filter(Boolean).at(-1) || root}
          {mode && ' · ' + mode}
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
