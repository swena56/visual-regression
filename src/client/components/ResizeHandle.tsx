import type { PointerEvent } from 'react';

/** A vertical divider between two panels: drag it, or focus it and use the left and right arrow keys. */
export function ResizeHandle({ label, value, min, max, step, onChange, fromPointer, className = '' }: {
  label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void;
  /** Called when a drag starts; returns the function that turns a pointer position into a value. */
  fromPointer: (e: PointerEvent) => (clientX: number) => number; className?: string;
}) {
  const set = (v: number) => onChange(Math.min(max, Math.max(min, v)));
  return (
    <div role="separator" tabIndex={0} aria-orientation="vertical" aria-label={label} title="Drag, or use the arrow keys, to resize"
      aria-valuenow={Math.round(value)} aria-valuemin={min} aria-valuemax={max}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        set(value + (e.key === 'ArrowLeft' ? -step : step));
      }}
      onPointerDown={(e) => {
        const at = fromPointer(e);
        const move = (ev: globalThis.PointerEvent) => set(at(ev.clientX));
        const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      }}
      className={`w-1 shrink-0 cursor-col-resize touch-none hover:bg-line-strong focus-visible:bg-accent ${className}`} />
  );
}
