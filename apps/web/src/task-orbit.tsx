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
const tones = ['#2b2824', '#524b41', '#857763', '#bca98d', '#e5d8c1', '#faf6ee'];
const glyphs = ' ·:;+*#';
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

// Port of ctf-mode/plugin/src/view.mjs. The ring planes only change when
// the camera moves, so cache the two layers separately around the planet.
const cosT = Math.cos(-0.32),
  sinT = Math.sin(-0.32);
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const rings = [1.38, 1.48, 1.58, 1.68, 1.92, 2.04, 2.16].flatMap((r, l) =>
  Array.from({ length: 220 }, (_, i) => {
    const a = ((i + l * 0.19) * tau) / 220,
      x = r * Math.cos(a) * cosT,
      y = r * Math.cos(a) * sinT,
      z = r * Math.sin(a);
    const sun = -0.54 * x - 0.42 * y + 0.73 * z;
    const t = clamp(
      (Math.sqrt(Math.max(0, r * r - (sun / Math.hypot(0.54, 0.42, 0.73)) ** 2)) - 0.72) / 0.6,
      0,
      1,
    );
    return {
      x,
      y,
      z,
      brightness:
        (sun < 0 ? 0.18 + 0.82 * t * t * (3 - 2 * t) : 1) * (0.86 + (0.14 * sun) / r) * (l < 4 ? 0.89 : 0.72),
      glyph: i % 17 === 0 ? ':' : '·',
    };
  }),
);
const camera = () => ({ time: 0, yaw: 0.25, pitch: 0.36 });
function scene(canvas: HTMLCanvasElement, clock: ReturnType<typeof camera>, paused: boolean) {
  const ctx = canvas.getContext('2d')!;
  const pins = Array.from(canvas.parentElement!.querySelectorAll<HTMLButtonElement>('.orbit-moon'));
  const planes = [document.createElement('canvas'), document.createElement('canvas')] as const;
  let width = 0,
    height = 0,
    scale = 1,
    frame = 0,
    last = 0,
    visible = true,
    dirty = true;
  let yaw = clock.yaw,
    pitch = clock.pitch,
    drag: number | undefined;
  let px = 0,
    py = 0;
  function render(now: number) {
    frame = 0;
    if (!visible || document.hidden || width <= 0 || height <= 0) return;
    const tick = last ? clamp((now - last) * 0.06, 0, 3) : 1;
    last = now;
    if (!paused) clock.time += tick;
    const moving = Math.abs(yaw - clock.yaw) + Math.abs(pitch - clock.pitch) > 0.0005;
    const ease = moving ? 1 - Math.pow(0.86, tick) : 1;
    clock.yaw += (yaw - clock.yaw) * ease;
    clock.pitch += (pitch - clock.pitch) * ease;
    const cy = Math.cos(clock.yaw),
      sy = Math.sin(clock.yaw),
      cp = Math.cos(clock.pitch),
      sp = Math.sin(clock.pitch);
    function rotate(x: number, y: number, z: number) {
      const depth = z * cy - x * sy;
      return { x: x * cy + z * sy, y: y * cp + depth * sp, z: depth * cp - y * sp };
    }
    const cx = width / 2,
      cy0 = height / 2,
      r = Math.max(1, Math.min(width * 0.19, height * 0.218, 218));
    function project(p: ReturnType<typeof rotate>) {
      const k = (r * 12) / Math.max(3.5, 12 - p.z);
      return { x: cx + p.x * k, y: cy0 + p.y * k };
    }
    if (dirty || moving) {
      const layers = planes.map((layer) => {
        if (layer.width !== canvas.width || layer.height !== canvas.height) {
          layer.width = canvas.width;
          layer.height = canvas.height;
        }
        const c = layer.getContext('2d')!;
        c.setTransform(scale, 0, 0, scale, 0, 0);
        c.clearRect(0, 0, width, height);
        c.font = '10px monospace';
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        return c;
      });
      for (const pt of rings) {
        const v = rotate(pt.x, pt.y, pt.z),
          p = project(v),
          c = layers[v.z < 0 ? 0 : 1]!;
        const light = Math.round(20 * (0.71 + 0.29 * Math.tanh(v.z * 0.85)) * pt.brightness) / 20;
        c.fillStyle =
          'rgba(' +
          Math.round(92 + 153 * light) +
          ',' +
          Math.round(82 + 151 * light) +
          ',' +
          Math.round(68 + 142 * light) +
          ',' +
          (0.24 + 0.72 * light) +
          ')';
        c.fillText(pt.glyph, p.x, p.y);
      }
      dirty = false;
    }
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(planes[0], 0, 0, width, height);
    ctx.fillStyle = '#07080c';
    ctx.beginPath();
    ctx.arc(cx, cy0, 0.99 * r, 0, tau);
    ctx.fill();
    const axis = rotate(-sinT, cosT, 0),
      meridian = rotate(cosT, sinT, 0),
      equator = rotate(0, 0, 1);
    const spin = clock.time * 0.0024,
      cs = Math.cos(spin),
      ss = Math.sin(spin);
    const cell = clamp(r / 12, 7.2, 10),
      bound = Math.floor(r / cell) * cell;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = cell * 1.15 + 'px monospace';
    for (let dy = -bound; dy <= bound; dy += cell)
      for (let dx = -bound; dx <= bound; dx += cell) {
        const x = dx / r,
          y = dy / r,
          rr = x * x + y * y;
        if (rr > 1) continue;
        const z = Math.sqrt(1 - rr),
          light = Math.max(0, -0.52 * x - 0.44 * y + 0.73 * z);
        const lat = axis.x * x + axis.y * y + axis.z * z;
        const lon =
          (meridian.x * x + meridian.y * y + meridian.z * z) * cs +
          (equator.x * x + equator.y * y + equator.z * z) * ss;
        const belts =
          0.071 * Math.sin(lat * 29 + 0.38 * Math.sin(lon * 8)) + 0.032 * Math.cos(lat * 61 + lon);
        const tone = clamp((0.15 + 0.85 * light + belts) * Math.pow(z, 0.35), 0, 1);
        ctx.fillStyle = tones[Math.round(tone * (tones.length - 1))]!;
        ctx.fillText(glyphs[Math.round(tone * (glyphs.length - 1))]!, cx + dx, cy0 + dy);
      }
    ctx.drawImage(planes[1], 0, 0, width, height);
    pins.forEach((pin, i) => {
      const a = clock.time * 0.008 + (i * tau) / pins.length;
      const v = rotate(Math.cos(a) * 2.6, Math.sin(a) * 0.65, Math.sin(a) * 2.6);
      const p = project(v);
      pin.style.transform =
        'translate(' +
        clamp(p.x, 52, width - 52) +
        'px,' +
        clamp(p.y, 36, height - 56) +
        'px) translate(-50%,-50%)';
    });
    if (!paused || moving) schedule();
  }
  function schedule() {
    if (!frame && visible && !document.hidden) frame = requestAnimationFrame(render);
  }
  function resize() {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    scale = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    dirty = true;
    schedule();
  }
  function start(e: PointerEvent) {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    drag = e.pointerId;
    px = e.clientX;
    py = e.clientY;
  }
  function move(e: PointerEvent) {
    if (e.pointerId !== drag) return;
    yaw += (e.clientX - px) * 0.007;
    pitch = clamp(pitch + (e.clientY - py) * 0.007, -1.45, 1.45);
    px = e.clientX;
    py = e.clientY;
    dirty = true;
    schedule();
  }
  function stop() {
    drag = undefined;
  }
  const observer = new ResizeObserver(resize),
    visibility = new IntersectionObserver(([e]) => {
      visible = !!e?.isIntersecting;
      last = 0;
      schedule();
    });
  observer.observe(canvas);
  visibility.observe(canvas);
  canvas.addEventListener('pointerdown', start);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('lostpointercapture', stop);
  document.addEventListener('visibilitychange', schedule);
  resize();
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    visibility.disconnect();
    canvas.removeEventListener('pointerdown', start);
    canvas.removeEventListener('pointermove', move);
    canvas.removeEventListener('lostpointercapture', stop);
    document.removeEventListener('visibilitychange', schedule);
  };
}

export function SkyPreview() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => scene(canvas.current!, camera(), true), []);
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
  const clock = useRef(camera());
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
