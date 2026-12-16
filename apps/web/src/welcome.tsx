import { useLayoutEffect, useRef } from 'react';
import { useLocale } from './locale.js';
import { useUI } from './store.js';

// Horizon 5's fixed halftone grid. Only repaint when the theme changes.
function Planet() {
  const theme = useUI((ui) => ui.theme);
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, 640, 310);
    ctx.save();
    ctx.scale(2, 2);
    ctx.translate(160, 77.5);
    ctx.rotate(-0.32);
    ctx.fillStyle = theme === 'ivory' ? '#ae501e' : '#ffb37e';
    for (let y = -60; y <= 60; y += 4)
      for (let x = -128; x <= 128; x += 4) {
        const a = x / 58,
          b = y / 58,
          d = a * a + b * b,
          k = Math.hypot(a, b * 4.4);
        const ring = k > 1.26 && k < 2.14 && !(k > 1.73 && k < 1.81) && (d > 1 || b > 0);
        if (!ring && d >= 1) continue;
        const z = Math.sqrt(Math.max(0, 1 - d));
        const tone = ring
          ? 0.58 + 0.4 * Math.cos(k * 31)
          : Math.max(0.14, 0.52 + z * 0.32 - a * 0.34 - b * 0.33 + 0.12 * Math.sin(b * 27));
        ctx.globalAlpha = Math.min(1, tone);
        ctx.beginPath();
        ctx.arc(x, y, 0.45 + 0.93 * tone, 0, 2 * Math.PI);
        ctx.fill();
      }
    ctx.restore();
  }, [theme]);
  return <canvas width={640} height={310} ref={ref} aria-hidden="true" />;
}

export function Welcome({ root, suggest }: { root: string; suggest: ((text: string) => void) | undefined }) {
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
      <Planet />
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
