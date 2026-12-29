import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as RMouseEvent, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import { ResizeHandle } from '../components/ResizeHandle';
import { artifactUrl } from '../lib/api';
import { useIsPhone } from '../lib/prefs';
import { cx } from '../ui';
import { AreaLayer } from './IgnoreAreas';
import { canvasOf, clampScale, excludedAreas, type Box, type CaptureRow, type IgnoredArea, type MaskView, type Mode } from './model';

/** One screenshot on the shared canvas. With a gap, its lower part moves down so it lines up with the other image. */
function Shot({ src, alt, w, h, scale, gap, opacity }: {
  src: string; alt: string; w: number; h: number; scale: number; gap?: { y: number; height: number } | null; opacity?: number;
}) {
  const img = (label: string, top = 0) => (
    <img src={src} alt={label} draggable={false} className="absolute left-0 block max-w-none select-none" style={{ top, width: w * scale, height: h * scale }} />
  );
  if (!gap) return <div className="absolute inset-0" style={{ opacity }}>{img(alt)}</div>;
  return (
    <div className="absolute inset-0" style={{ opacity }}>
      <div className="absolute left-0 top-0 overflow-hidden" style={{ width: w * scale, height: gap.y * scale }}>{img(alt)}</div>
      <div className="absolute left-0 overflow-hidden" style={{ top: (gap.y + gap.height) * scale, width: w * scale, height: (h - gap.y) * scale }}>
        {img('', -gap.y * scale)}
      </div>
    </div>
  );
}

interface StageProps {
  c: CaptureRow; mode: Mode; scale: number; fitScale: number; onScaleChange: (s: number) => void;
  /** Asks to show the next or previous changed region, or an area of the canvas. */
  regionCmd: { dir: number; box?: Box; nonce: number } | null; onRegion: (i: number | null) => void; opacity: number; split: number; onSplit: (v: number) => void;
  paneSplit: number; onPaneSplit: (v: number) => void; maskView: MaskView;
  /** Set while areas to ignore are being drawn: the current screenshot alone, as it was captured. */
  drawing?: { areas: IgnoredArea[]; draft: Box | null; onDraft: (b: Box) => void } | null;
}

/** Where the images start in their pane: they are in the middle while the pane is wider. */
const imageLeft = (scroller: HTMLElement) => (scroller.firstElementChild as HTMLElement | null)?.offsetLeft ?? 0;

/** Image workspace: panes share one scale and one scroll position, with wheel zoom, drag pan, double-click zoom and a minimap. */
export function Stage({ c, mode, scale, fitScale, onScaleChange, regionCmd, onRegion, opacity, split, onSplit, paneSplit, onPaneSplit, maskView, drawing }: StageProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollers = useRef<(HTMLDivElement | null)[]>([]);
  const phone = useIsPhone();
  const center = useRef({ x: 0.5, y: 0 });
  /** Until the reviewer moves the view, a capture shows its top, or its first change when that is further down. */
  const untouched = useRef(true);
  const anchor = useRef<{ ix: number; iy: number; cx: number; cy: number } | null>(null);
  const regionIdx = useRef(-1);
  const [regionShown, setRegionShown] = useState(-1);
  const [area, setArea] = useState<Box | null>(null);
  const handled = useRef(regionCmd);
  const [blinkOn, setBlinkOn] = useState(false);
  const [minimap, setMinimap] = useState({ l: 0, t: 0, w: 1, h: 1 });

  const refUrl = artifactUrl(c.reference_sha256);
  const curUrl = artifactUrl(c.current_sha256);
  const diffUrl = artifactUrl(c.diff_sha256);
  const curW = c.width ?? c.reference_width ?? 1;
  const curH = c.height ?? c.reference_height ?? 1;
  const refW = c.reference_width ?? curW;
  const refH = c.reference_height ?? curH;
  const { w: allW, h: allH } = canvasOf(c);
  const curGap = !drawing && c.alignment?.kind === 'removed' ? c.alignment : null;
  const refGap = c.alignment?.kind === 'added' ? c.alignment : null;
  const sized = (w: number, h: number) => ({ width: Math.round(w * scale), height: Math.round(h * scale) });

  // Reset the view when the capture changes (before the restore effect below runs).
  useLayoutEffect(() => {
    center.current = { x: 0.5, y: 0 };
    untouched.current = true;
    regionIdx.current = -1;
    setRegionShown(-1);
    setArea(null);
  }, [c.id]);

  useEffect(() => {
    if (mode !== 'blink') return;
    const t = setInterval(() => setBlinkOn((b) => !b), 600);
    return () => clearInterval(t);
  }, [mode]);

  // Restore the view after a scale change, a mode change (panes remount) or a capture change.
  // A pointer-anchored zoom keeps the point under the cursor in place.
  useLayoutEffect(() => {
    const els = scrollers.current.filter((el): el is HTMLDivElement => !!el);
    const a = anchor.current;
    anchor.current = null;
    const first = c.regions[0];
    for (const el of els) {
      if (a) {
        el.scrollLeft = a.ix * scale - a.cx + imageLeft(el);
        el.scrollTop = a.iy * scale - a.cy;
      } else if (untouched.current) {
        const below = first && (first.y + Math.min(first.height, 100)) * scale > el.clientHeight;
        el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
        el.scrollTop = below ? first.y * scale - 80 : 0;
      } else {
        el.scrollLeft = center.current.x * el.scrollWidth - el.clientWidth / 2;
        el.scrollTop = center.current.y * el.scrollHeight - el.clientHeight / 2;
      }
    }
    if (els[0]) updateView(els[0]);
    // The regions belong to the capture, so its id covers them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scale, mode, c.id]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const touch = () => { untouched.current = false; };
    const events = ['pointerdown', 'wheel', 'touchstart', 'keydown'] as const;
    for (const e of events) root.addEventListener(e, touch, { capture: true, passive: true });
    return () => { for (const e of events) root.removeEventListener(e, touch, { capture: true }); };
  }, []);

  // Mouse wheel zooms at the pointer. Attached natively so preventDefault works.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      const el = (e.target as HTMLElement).closest<HTMLDivElement>('[data-scroller]');
      if (!el) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      const next = clampScale(scale * Math.exp(-e.deltaY * 0.0015));
      if (Math.abs(next - scale) < 1e-6) return;
      anchor.current = { ix: (el.scrollLeft + cx - imageLeft(el)) / scale, iy: (el.scrollTop + cy) / scale, cx, cy };
      onScaleChange(next);
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, [scale, onScaleChange]);

  // Two fingers zoom around the point between them. One finger is left to the browser, which scrolls.
  const pinch = useRef<{ distance: number; scale: number } | null>(null);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const distance = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const onStart = (e: TouchEvent) => { if (e.touches.length === 2) pinch.current = { distance: distance(e.touches), scale }; };
    const onMove = (e: TouchEvent) => {
      const el = (e.target as HTMLElement).closest<HTMLDivElement>('[data-scroller]');
      if (!el || !pinch.current || e.touches.length !== 2) return;
      e.preventDefault();
      const next = clampScale(pinch.current.scale * (distance(e.touches) / pinch.current.distance));
      if (Math.abs(next - scale) < 1e-4) return;
      const rect = el.getBoundingClientRect();
      const cx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left, cy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - rect.top;
      anchor.current = { ix: (el.scrollLeft + cx - imageLeft(el)) / scale, iy: (el.scrollTop + cy) / scale, cx, cy };
      onScaleChange(next);
    };
    const onEnd = (e: TouchEvent) => { if (e.touches.length < 2) pinch.current = null; };
    root.addEventListener('touchstart', onStart, { passive: true });
    root.addEventListener('touchmove', onMove, { passive: false });
    for (const end of ['touchend', 'touchcancel'] as const) root.addEventListener(end, onEnd);
    return () => {
      root.removeEventListener('touchstart', onStart);
      root.removeEventListener('touchmove', onMove);
      for (const end of ['touchend', 'touchcancel'] as const) root.removeEventListener(end, onEnd);
    };
  }, [scale, onScaleChange]);

  // Changed-region navigation: n / Shift+n (and the toolbar buttons) scroll the region into view.
  useEffect(() => {
    // One given for the capture shown before is not for this one.
    if (!regionCmd || regionCmd === handled.current) return;
    handled.current = regionCmd;
    if (regionCmd.box) {
      untouched.current = false;
      regionIdx.current = -1;
      setRegionShown(-1);
      setArea(regionCmd.box);
      onRegion(null);
      bringIntoView(regionCmd.box);
      return;
    }
    if (!c.regions.length) return;
    untouched.current = false;
    const n = c.regions.length;
    const base = regionIdx.current < 0 ? (regionCmd.dir > 0 ? -1 : n) : regionIdx.current;
    const next = (base + regionCmd.dir + n) % n;
    showRegion(next);
    bringIntoView(c.regions[next]);
    // Only when asked to move: zooming must not scroll back to the region.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [regionCmd]);

  function showRegion(i: number) {
    regionIdx.current = i;
    setRegionShown(i);
    setArea(c.regions[i]);
    onRegion(i);
  }
  function bringIntoView(r: Box) {
    const el = scrollers.current.find((s): s is HTMLDivElement => !!s);
    el?.scrollTo({ left: Math.max(0, r.x * scale - 80), top: Math.max(0, r.y * scale - 80), behavior: 'smooth' });
  }

  function updateView(el: HTMLDivElement) {
    const sw = el.scrollWidth || 1, sh = el.scrollHeight || 1;
    setMinimap({ l: el.scrollLeft / sw, t: el.scrollTop / sh, w: el.clientWidth / sw, h: el.clientHeight / sh });
  }

  // Keep every pane at the same relative position, and remember the centre for the next mode or scale change.
  const onScrollEl = (el: HTMLDivElement) => {
    const sw = el.scrollWidth || 1, sh = el.scrollHeight || 1;
    center.current = { x: (el.scrollLeft + el.clientWidth / 2) / sw, y: (el.scrollTop + el.clientHeight / 2) / sh };
    const fx = el.scrollLeft / Math.max(1, sw - el.clientWidth);
    const fy = el.scrollTop / Math.max(1, sh - el.clientHeight);
    for (const s of scrollers.current) {
      if (!s || s === el) continue;
      const tx = fx * Math.max(0, s.scrollWidth - s.clientWidth);
      const ty = fy * Math.max(0, s.scrollHeight - s.clientHeight);
      if (Math.abs(s.scrollLeft - tx) > 0.5) s.scrollLeft = tx;
      if (Math.abs(s.scrollTop - ty) > 0.5) s.scrollTop = ty;
    }
    updateView(el);
  };

  const onPanStart = (e: RPointerEvent<HTMLDivElement>) => {
    // A finger scrolls the pane by itself; only the mouse needs help.
    if (mode === 'slider' || e.button !== 0 || e.pointerType !== 'mouse') return;
    const el = e.currentTarget;
    const start = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop };
    const move = (ev: PointerEvent) => {
      el.scrollLeft = start.l - (ev.clientX - start.x);
      el.scrollTop = start.t - (ev.clientY - start.y);
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const onDoubleClick = (e: RMouseEvent<HTMLDivElement>) => {
    if (mode === 'slider') return;
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
    const next = scale < 2 ? 2 : fitScale;
    anchor.current = { ix: (el.scrollLeft + cx - imageLeft(el)) / scale, iy: (el.scrollTop + cy) / scale, cx, cy };
    onScaleChange(clampScale(next));
  };

  const place = (r: Box) => ({ left: r.x * scale, top: r.y * scale, width: r.width * scale, height: r.height * scale });
  // For the mouse only: the keyboard has n and Shift+n, and the details list every change. A press that pans is not a click.
  const pressed = useRef({ x: 0, y: 0 });
  const regionBoxes = (outlined: boolean) => c.regions.map((r, i) => (
    <div key={i} data-region={i} aria-hidden title="Show what changed here" className={cx('absolute cursor-pointer border-2 hover:border-red-500', outlined ? 'border-red-500/80' : 'border-transparent')} style={place(r)}
      onPointerDown={(e) => { pressed.current = { x: e.clientX, y: e.clientY }; }}
      onClick={(e) => { if (Math.hypot(e.clientX - pressed.current.x, e.clientY - pressed.current.y) < 5) showRegion(i); }} />
  ));
  // The region or element being looked at, on every image, so the same place is easy to find in both.
  const areaBox = () => area && !drawing && <div data-shown-area className={cx('pointer-events-none absolute border-2 border-amber-400', regionShown >= 0 && mode === 'highlight' && 'bg-amber-400/20')} style={place(area)} />;

  // Excluded regions are drawn on every pane, including the difference image, so nothing is hidden silently.
  const maskLayer = () => (maskView === 'hide' ? null : excludedAreas(c).map((m, i) => (
    <div key={`mask-${i}`} title={`Excluded from comparison by "${m.selector}"`}
      className={`pointer-events-none absolute ${maskView === 'outline' ? 'border border-dashed border-violet-500' : 'bg-violet-500/25'}`}
      style={{ left: m.x * scale, top: (m.y + (curGap && m.y >= curGap.y ? curGap.height : 0)) * scale, width: m.width * scale, height: m.height * scale }} />
  )));

  // An image larger than its pane is scrolled with the arrow keys, so the pane has to take the focus.
  const focusable = (label: string) => ({ tabIndex: 0, role: 'region', 'aria-label': `${label} image` });

  const pane = (idx: number, label: string, src: string | null, w: number, h: number, gap: typeof curGap = null, extra?: ReactNode) => (
    <div key={label} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="truncate pb-1 text-sm text-muted">{label}</div>
      <div data-scroller {...focusable(label)} ref={(el) => { scrollers.current[idx] = el; }} onScroll={(e) => onScrollEl(e.currentTarget)}
        onPointerDown={onPanStart} onDoubleClick={onDoubleClick}
        className="relative min-h-0 flex-1 cursor-grab touch-pan-x touch-pan-y overflow-auto rounded-md border border-line bg-hover">
        {src ? (
          <div className="relative mx-auto" style={sized(allW, allH)}>
            <Shot src={src} alt={label} w={w} h={h} scale={scale} gap={gap} />
            {extra}
            {!drawing && maskLayer()}
            {areaBox()}
          </div>
        ) : <div className="p-6 text-muted">No image</div>}
      </div>
    </div>
  );

  let body: ReactNode;
  if (drawing) {
    body = pane(0, 'Current', curUrl, curW, curH, null, <AreaLayer w={curW} h={curH} scale={scale} {...drawing} />);
  } else if (mode === 'side') {
    body = (
      <>
        <div className="flex min-w-0" style={{ flex: `0 0 calc(${paneSplit}% - 4px)` }}>{pane(0, 'Reference', refUrl, refW, refH, refGap)}</div>
        <ResizeHandle label="Resize comparison panels" value={paneSplit} min={20} max={80} step={5} onChange={onPaneSplit} className="rounded"
          fromPointer={() => { const box = rootRef.current!.getBoundingClientRect(); return (x) => ((x - box.left) / box.width) * 100; }} />
        <div className="flex min-w-0 flex-1">{pane(1, 'Current', curUrl, curW, curH, curGap, regionBoxes(false))}</div>
      </>
    );
  } else if (mode === 'three') {
    body = <>{pane(0, 'Reference', refUrl, refW, refH, refGap)}{pane(1, 'Current', curUrl, curW, curH, curGap, regionBoxes(false))}{pane(2, 'Difference', diffUrl, allW, allH)}</>;
  } else if (mode === 'reference') {
    body = pane(0, 'Reference', refUrl, refW, refH, refGap);
  } else if (mode === 'blink') {
    body = blinkOn ? pane(0, 'Blinking: current', curUrl, curW, curH, curGap) : pane(0, 'Blinking: reference', refUrl, refW, refH, refGap);
  } else if (mode === 'highlight') {
    body = pane(0, 'Current with differences highlighted', curUrl, curW, curH, curGap, (
      <>
        {diffUrl && <img src={diffUrl} alt="" draggable={false} className="pointer-events-none absolute left-0 top-0 block max-w-none" style={{ ...sized(allW, allH), opacity: opacity / 100 }} />}
        {regionBoxes(true)}
      </>
    ));
  } else if (mode === 'overlay') {
    body = (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="truncate pb-1 text-sm text-muted">Reference under current, at {opacity}% opacity</div>
        <div data-scroller {...focusable('Reference under current')} ref={(el) => { scrollers.current[0] = el; }} onScroll={(e) => onScrollEl(e.currentTarget)} onPointerDown={onPanStart} onDoubleClick={onDoubleClick}
          className="relative min-h-0 flex-1 cursor-grab touch-pan-x touch-pan-y overflow-auto rounded-md border border-line bg-hover">
          <div className="relative mx-auto" style={sized(allW, allH)}>
            {refUrl && <Shot src={refUrl} alt="reference" w={refW} h={refH} scale={scale} gap={refGap} />}
            {curUrl && <Shot src={curUrl} alt="current" w={curW} h={curH} scale={scale} gap={curGap} opacity={opacity / 100} />}
            {areaBox()}
          </div>
        </div>
      </div>
    );
  } else if (mode === 'slider') {
    body = (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="truncate pb-1 text-sm text-muted">Drag the divider · reference left, current right · {Math.round(split)}%</div>
        <div data-scroller {...focusable('Reference left, current right')} ref={(el) => { scrollers.current[0] = el; }} onScroll={(e) => onScrollEl(e.currentTarget)}
          className="relative min-h-0 flex-1 overflow-auto rounded-md border border-line bg-hover">
          <div className="relative mx-auto touch-pan-y select-none" style={sized(allW, allH)}
            onPointerDown={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              const move = (ev: PointerEvent) => onSplit(Math.min(100, Math.max(0, ((ev.clientX - box.left) / box.width) * 100)));
              const up = () => {
                window.removeEventListener('pointermove', move);
                for (const end of ['pointerup', 'pointercancel']) window.removeEventListener(end, up);
              };
              window.addEventListener('pointermove', move);
              for (const end of ['pointerup', 'pointercancel']) window.addEventListener(end, up);
              onSplit(Math.min(100, Math.max(0, ((e.clientX - box.left) / box.width) * 100)));
            }}>
            {/* Both layers are clipped at the divider, so neither shows through where the other is smaller. */}
            <div className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}>
              {refUrl && <Shot src={refUrl} alt="reference" w={refW} h={refH} scale={scale} gap={refGap} />}
            </div>
            <div className="absolute inset-0" style={{ clipPath: `inset(0 0 0 ${split}%)` }}>
              {curUrl && <Shot src={curUrl} alt="current" w={curW} h={curH} scale={scale} gap={curGap} />}
            </div>
            <div className="pointer-events-none absolute inset-y-0 w-0.5 bg-blue-500" style={{ left: `${split}%` }} />
          </div>
        </div>
      </div>
    );
  } else {
    body = pane(0, 'Current', curUrl, curW, curH, curGap);
  }

  // On a phone it would cover the screenshot, and a finger scrolls anyway.
  const showMinimap = !phone && (minimap.w < 0.999 || minimap.h < 0.999);
  const mapScale = Math.min(160 / allW, 240 / allH);
  return (
    <div ref={rootRef} className="relative flex min-h-0 min-w-0 flex-1 gap-2">
      {body}
      {showMinimap && (
        <div className="absolute bottom-3 right-3 z-10 cursor-pointer overflow-hidden rounded border border-line-strong bg-raised shadow" style={{ width: allW * mapScale, height: allH * mapScale }}
          title="Minimap: click to move the view"
          onPointerDown={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const fx = (e.clientX - rect.left) / rect.width, fy = (e.clientY - rect.top) / rect.height;
            for (const s of scrollers.current) {
              if (!s) continue;
              s.scrollLeft = fx * s.scrollWidth - s.clientWidth / 2;
              s.scrollTop = fy * s.scrollHeight - s.clientHeight / 2;
            }
          }}>
          {(curUrl ?? refUrl) && <Shot src={(curUrl ?? refUrl)!} alt="" w={curW} h={curH} scale={mapScale} gap={curUrl ? curGap : null} />}
          <div className="pointer-events-none absolute border-2 border-blue-500 bg-blue-500/15"
            style={{ left: `${minimap.l * 100}%`, top: `${minimap.t * 100}%`, width: `${minimap.w * 100}%`, height: `${minimap.h * 100}%` }} />
        </div>
      )}
    </div>
  );
}
