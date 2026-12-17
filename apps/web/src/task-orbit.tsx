import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { working } from './api.js';
import { useLocale } from './locale.js';
import { useReading } from './reading.js';
import './task-orbit.css';

type Member = { id: string; status: string };
type OrbitProps = {
  members: Member[];
  selected: string;
  onSelect: (id: string) => void;
  done: number;
  total: number;
  title: string;
  deadline: string;
  assignmentCount: number;
};

const tau = Math.PI * 2;
const tones = ['#393139', '#615044', '#927455', '#ba9066', '#efbb86', '#ffe0b4', '#fff5dc'];
const glyphs = '·.:;+*#';
const states = new Map([
  ['running', '运行中'],
  ['completed', '已完成'],
  ['cancelled', '已取消'],
  ['paused', '已暂停'],
  ['idle', '空闲'],
  ['queued', '排队中'],
  ['failed', '失败'],
  ['waiting', '等待中'],
  ['stopped', '已停止'],
  ['interrupted', '已中断'],
  ['cancelling', '停止中'],
  ['created', '已创建'],
  ['blocked', '受阻'],
  ['thinking', '思考中'],
  ['streaming', '输出中'],
  ['tool', '调用工具'],
  ['waiting_approval', '待审批'],
  ['compacting', '压缩中'],
  ['retrying', '重试中'],
]);

export function taskStatus(value: string, zh: boolean) {
  return zh ? (states.get(value) ?? value) : value.replaceAll('_', ' ');
}

function scene(canvas: HTMLCanvasElement, clock: { time: number; tilt: number }, paused: boolean) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const satellites = Array.from(canvas.parentElement!.querySelectorAll<HTMLButtonElement>('.orbit-moon'));
  let width = 0,
    height = 0,
    frame = 0,
    last = 0,
    visible = true;
  let drag: { x: number; tilt: number } | undefined;

  function render() {
    if (!ctx || !width || !height) return;
    const { time, tilt } = clock;
    const radius = Math.min(width / 5.7, height / 3.62);
    const cx = width / 2,
      cy = height / 2;
    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(tilt);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // Draw each half separately so the opaque sphere eclipses the rear arc.
    const rings = (front: boolean) => {
      ctx.font = '10px monospace';
      for (const [i, scale] of [1.34, 1.4, 1.46, 1.53, 1.6, 1.77, 1.84, 1.91, 2.02, 2.1].entries()) {
        const count = Math.ceil(radius * scale * 0.78);
        const offset = ((time * 6) / scale + i * 0.19) % 1;
        const r = radius * scale;
        for (let j = 0; j < count; j++) {
          const a = Math.PI * ((j + offset) / count + (front ? 0 : 1));
          const x = Math.cos(a),
            z = Math.sin(a);
          ctx.fillStyle = front ? '#ffcf9d' : '#d7ad89';
          ctx.globalAlpha = (0.5 + 0.4 * z - 0.09 * x) * (i < 5 ? 1 : 0.78);
          ctx.fillText('·', r * x, r * z * 0.34);
        }
      }
      ctx.globalAlpha = 1;
    };
    rings(false);
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, tau);
    ctx.fillStyle = '#0b0b12';
    ctx.fill();
    // Sample a rotating sphere in screen space. Latitude drives the belts,
    // longitude moves their finer texture independently of the light source.
    const cell = Math.max(4, radius / 22);
    ctx.font = cell * 1.26 + 'px monospace';
    for (let row = -Math.floor(radius / cell); row * cell <= radius; row++) {
      const y = (row * cell) / radius;
      for (let col = -Math.floor(radius / cell); col * cell <= radius; col++) {
        const x = (col * cell) / radius;
        const depth = 1 - x * x - y * y;
        if (depth <= 0) continue;
        const z = Math.sqrt(depth),
          lat = 0.94 * y - 0.34 * z;
        const lon = Math.atan2(x, 0.34 * y + 0.94 * z) + time * 0.14;
        const bands =
          0.1 * Math.sin(lat * 30 + 0.45 * Math.sin(lon * 7)) + 0.06 * Math.sin(lat * 85 + lon * 2);
        const light = Math.max(0, -0.35 * x - 0.65 * y + 0.61 * z);
        const index = Math.min(6, Math.max(0, Math.round((light + bands) * 6)));
        ctx.fillStyle = tones[index]!;
        ctx.fillText(glyphs[index]!, col * cell, row * cell);
      }
    }
    rings(true);
    ctx.restore();
    const narrow = width <= 480;
    const rx = Math.max(0, Math.min(cx - (narrow ? 40 : 56), radius * 3.05));
    const ry = Math.max(0, Math.min(cy - 58, radius * (narrow ? 2 : 1.33)));
    const slope = narrow ? 0.08 : Math.min(0.37, (rx * 0.28) / Math.max(1, ry));
    const location = (a: number) =>
      [cx + rx * Math.cos(a), cy + ry * (0.85 * Math.sin(a) - slope * Math.cos(a))] as const;
    ctx.strokeStyle = '#ffd3a748';
    ctx.setLineDash([2, 7]);
    ctx.beginPath();
    for (let i = 0; i <= 180; i++) ctx.lineTo(...location((tau * i) / 180));
    ctx.stroke();
    satellites.forEach((pin, i) => {
      const a = time * 0.11 + (i * tau) / satellites.length;
      const [x, y] = location(a);
      pin.style.transform = 'translate(' + x + 'px,' + y + 'px) translate(-50%,-50%)';
    });
  }

  function resize() {
    if (canvas.clientWidth === width && canvas.clientHeight === height) return;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    const scale = Math.min(devicePixelRatio, 2);
    if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
    if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale);
    ctx?.setTransform(scale, 0, 0, scale, 0, 0);
    render();
  }
  function animate(now: number) {
    if (now - last >= 1000 / 32) {
      if (last) clock.time += Math.min(0.1, (now - last) / 1000);
      last = now;
      render();
    }
    frame = requestAnimationFrame(animate);
  }
  function schedule() {
    cancelAnimationFrame(frame);
    last = 0;
    if (!paused && visible && !document.hidden) frame = requestAnimationFrame(animate);
  }
  function start(e: PointerEvent) {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, tilt: clock.tilt };
  }
  function move(e: PointerEvent) {
    if (!drag) return;
    clock.tilt = Math.max(-0.57, Math.min(0.57, drag.tilt + ((e.clientX - drag.x) / width) * 2));
    render();
  }
  function stop() {
    drag = undefined;
  }
  const watcher = new ResizeObserver(resize);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting;
    schedule();
  });
  watcher.observe(canvas);
  visibility.observe(canvas);
  canvas.addEventListener('pointerdown', start);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('lostpointercapture', stop);
  document.addEventListener('visibilitychange', schedule);
  resize();
  schedule();
  return () => {
    cancelAnimationFrame(frame);
    watcher.disconnect();
    visibility.disconnect();
    canvas.removeEventListener('pointerdown', start);
    canvas.removeEventListener('pointermove', move);
    canvas.removeEventListener('lostpointercapture', stop);
    document.removeEventListener('visibilitychange', schedule);
  };
}

export function SkyPreview() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => scene(canvas.current!, { time: 0, tilt: -0.32 }, true), []);
  return <canvas ref={canvas} aria-hidden="true" />;
}

export function TaskOrbit({
  members,
  selected,
  onSelect,
  done,
  total,
  title,
  deadline,
  assignmentCount,
}: OrbitProps) {
  const { t, zh } = useLocale();
  const canvas = useRef<HTMLCanvasElement>(null);
  const clock = useRef({ time: 0, tilt: -0.32 });
  const reduced = useReading((s) => s.reduced);
  const [paused, setPaused] = useState(
    () => reduced || matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const [holding, setHolding] = useState<string>();
  useEffect(() => {
    const preference = matchMedia('(prefers-reduced-motion: reduce)');
    const changed = () => setPaused(reduced || preference.matches);
    changed();
    preference.addEventListener('change', changed);
    return () => preference.removeEventListener('change', changed);
  }, [reduced]);
  const page = Math.floor(
    Math.max(
      0,
      members.findIndex((m) => m.id === selected),
    ) / 6,
  );
  const moons = members.slice(page * 6, page * 6 + 6);
  const ids = JSON.stringify(moons.map((m) => m.id));
  const stationary = paused || moons.some((m) => m.id === holding);
  useLayoutEffect(() => scene(canvas.current!, clock.current, stationary), [ids, stationary]);
  const percent = total > 0 ? Math.max(0, Math.min(100, Math.round((done * 100) / total))) : undefined;
  const name = (m: Member) => (m.id === 'main' ? t('Main agent', '主代理') : m.id);
  const state = (m: Member) => taskStatus(m.status, zh);
  return (
    <section className="task-orbit" aria-label={t('Orbit board', '星轨看板')}>
      <div className="orbit-heading">
        <strong title={title}>{title}</strong>
        <small>
          {t(
            'Drag to rotate · Select a satellite to open its conversation',
            '拖动旋转视角，点击卫星查看对话',
          )}
        </small>
        <button type="button" className="secondary" onClick={() => setPaused(!paused)}>
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
            <path d={paused ? 'M4 2L14 8L4 14Z' : 'M3 2H6V14H3ZM10 2H13V14H10Z'} />
          </svg>
          {paused ? t('Resume animation', '继续动画') : t('Pause animation', '暂停动画')}
        </button>
      </div>
      <dl className="orbit-stats">
        <div>
          <dt>
            {assignmentCount
              ? t('Assignments completed', '分工完成进度')
              : t('Members finished', '成员完成进度')}
          </dt>
          <dd>{total ? done + ' / ' + total : '—'}</dd>
        </div>
        <div>
          <dt>{t('Members', '成员')}</dt>
          <dd>{members.length}</dd>
        </div>
        <div>
          <dt>{t('Active members', '活跃成员')}</dt>
          <dd>{members.filter((m) => working(m.status)).length}</dd>
        </div>
        <div>
          <dt>{t('Deadline', '截止时间')}</dt>
          <dd>{deadline ? deadline.replace('T', ' ') : '—'}</dd>
        </div>
      </dl>
      <div className="orbit-grid">
        <div className="orbit-sky">
          <canvas ref={canvas} aria-hidden="true" />
          <span className="orbit-caption">ORBIT　/　{paused ? 'PAUSED' : 'LIVE'}</span>
          {moons.map((m) => (
            <button
              key={m.id}
              className="orbit-moon"
              type="button"
              title={name(m) + ' · ' + state(m)}
              aria-pressed={m.id === selected}
              onPointerEnter={(e) => {
                if (e.pointerType === 'mouse') setHolding(m.id);
              }}
              onPointerLeave={() => setHolding(undefined)}
              onFocus={(e) => {
                if (e.currentTarget.matches(':focus-visible')) setHolding(m.id);
              }}
              onBlur={() => setHolding(undefined)}
              onClick={() => onSelect(m.id)}
            >
              <i />
              <span>{m.id === 'main' ? t('Main', '主代理') : name(m)}</span>
            </button>
          ))}
          <div className="orbit-progress">
            <span>{t('Progress', '完成进度')}</span>
            <strong>{percent === undefined ? '—' : done + ' / ' + total + '　' + percent + '%'}</strong>
            {percent !== undefined && (
              <progress aria-label={t('Progress', '完成进度')} max={total} value={done} />
            )}
          </div>
        </div>
        <div className="orbit-members">
          <h3>
            {t('Members', '成员状态')} <span>{members.length}</span>
          </h3>
          {!members.length && <p>{t('No members yet', '暂无成员')}</p>}
          <div>
            {members.map((m) => (
              <button
                type="button"
                key={m.id}
                aria-pressed={m.id === selected}
                onClick={() => onSelect(m.id)}
                title={name(m)}
              >
                <i data-status={m.status} />
                <span>{name(m)}</span>
                <small>{state(m)}</small>
              </button>
            ))}
          </div>
          {members.length > 0 && (
            <p>
              <span className="task-eyebrow">SELECTED　/　{selected}</span>
              <button type="button" onClick={() => onSelect(selected)}>
                {t('View conversation', '查看对话')} ↗
              </button>
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
