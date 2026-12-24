import { plural } from '../lib/format';
import { cx, IconButton, Menu, Segmented, type MenuEntry } from '../ui';
import { MODES, type Fit, type MaskView, type Mode } from './model';

const MAIN: Mode[] = ['side', 'slider', 'overlay', 'highlight'];
/** One image at a time: there is no room for two next to each other. */
const MAIN_PHONE: Mode[] = ['highlight', 'slider', 'reference', 'current'];
export const PHONE_MODES = MODES.filter((m) => m.panels === 1).map((m) => m.id);

const FITS: { id: Fit; label: string; keys: string }[] = [
  { id: 'screen', label: 'Fit to screen', keys: '0' }, { id: 'width', label: 'Fit width', keys: 'w' },
  { id: 'height', label: 'Fit height', keys: 'h' }, { id: 'actual', label: 'Actual pixels (100%)', keys: '9' },
];
const MASKS: { id: MaskView; label: string }[] = [{ id: 'outline', label: 'Outlined' }, { id: 'translucent', label: 'Tinted' }, { id: 'hide', label: 'Hidden' }];

/** How the images are compared, how large they are drawn, and moving between the changes. */
export function Toolbar({ phone, mode, hasRef, onMode, fit, scale, onZoom, maskView, onMaskView, regions, onRegion, opacity, onOpacity, split, onSplit, drawing = false }: {
  /** Only the zoom is of use while areas are drawn on the screenshot. */
  drawing?: boolean;
  phone: boolean; mode: Mode; hasRef: boolean; onMode: (m: Mode) => void;
  fit: Fit; scale: number; onZoom: (fit: Fit, custom?: number) => void;
  maskView: MaskView; onMaskView: (m: MaskView) => void; regions: number; onRegion: (dir: number) => void;
  opacity: number; onOpacity: (v: number) => void; split: number; onSplit: (v: number) => void;
}) {
  const main = phone ? MAIN_PHONE : MAIN;
  const option = (id: Mode) => MODES.find((m) => m.id === id)!;
  const others = MODES.filter((m) => !main.includes(m.id) && (!phone || PHONE_MODES.includes(m.id)));
  const other = others.find((m) => m.id === mode);
  const views: MenuEntry[] = [
    { heading: 'More views' },
    ...others.map((m) => ({ label: m.label, checked: mode === m.id, disabled: m.id !== 'current' && !hasRef, keys: phone ? undefined : String(MODES.indexOf(m) + 1), onSelect: () => onMode(m.id) })),
    { heading: 'Areas excluded from comparison' },
    ...MASKS.map((m) => ({ label: m.label, checked: maskView === m.id, onSelect: () => onMaskView(m.id) })),
  ];
  const range = (label: string, value: number, onChange: (v: number) => void) => (
    <label className="flex items-center gap-2 text-sm text-muted">{label}<input type="range" min="0" max="100" value={value} onChange={(e) => onChange(Number(e.target.value))} className="w-24" /></label>
  );
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1">
      {!drawing && <Segmented label="Comparison" value={mode} onChange={onMode} className={cx(phone && 'w-full')}
        options={main.map((id) => { const m = option(id); return { id, label: m.short, title: `${m.label} (${MODES.indexOf(m) + 1})`, disabled: id !== 'current' && !hasRef }; })} />}
      {!drawing && <Menu size="sm" variant={other ? 'secondary' : 'ghost'} label="More views and masks" items={views}>{other ? other.short : 'View'}</Menu>}
      {!drawing && (mode === 'overlay' || mode === 'highlight') && !phone && range(mode === 'overlay' ? 'Opacity' : 'Highlight', opacity, onOpacity)}
      {!drawing && mode === 'slider' && !phone && range('Split', split, onSplit)}
      <div className="ml-auto flex items-center gap-3">
        {!drawing && regions > 0 && (
          <div className="flex items-center">
            <span className="mr-1 text-sm text-muted">{phone ? plural(regions, 'change') : plural(regions, 'changed region')}</span>
            <IconButton size="sm" icon="arrowUp" label="Previous changed region" title="Previous changed region (Shift+n)" onClick={() => onRegion(-1)} />
            <IconButton size="sm" icon="arrowDown" label="Next changed region" title="Next changed region (n)" onClick={() => onRegion(1)} />
          </div>
        )}
        <div className="flex items-center">
          {!phone && <IconButton size="sm" icon="minus" label="Zoom out" title="Zoom out (−)" onClick={() => onZoom('custom', scale / 1.25)} />}
          <Menu size="sm" variant="ghost" label={`Zoom, ${Math.round(scale * 100)}%`} className="tabular"
            items={FITS.map((f) => ({ label: f.label, keys: phone ? undefined : f.keys, checked: fit === f.id, onSelect: () => onZoom(f.id, 1) }))}>{Math.round(scale * 100)}%</Menu>
          {!phone && <IconButton size="sm" icon="plus" label="Zoom in" title="Zoom in (+)" onClick={() => onZoom('custom', scale * 1.25)} />}
        </div>
      </div>
    </div>
  );
}
