import { useState } from 'react';
import { Check, Dialog, Input } from '../ui';

const SHORTCUTS: [string, string][] = [
  ['j / ↓', 'Next capture'], ['k / ↑', 'Previous capture'], ['Shift + j / k', 'Extend selection while moving'],
  ['x', 'Select or deselect the active capture'], ['Shift + click', 'Select a range of captures'], ['/', 'Search captures'],
  ['a', 'Approve change'], ['r', 'Reject change (asks for a comment)'], ['d', 'Defer: move to next unreviewed'], ['Ctrl + z', 'Undo the last approval or rejection'],
  ['p', 'Promote to reference (Enter confirms in the dialog)'], ['Shift + p', 'Approve and promote'],
  ['1 – 8', 'Comparison mode (1 side, 2 three-panel, 3 overlay, 4 slider, 5 blink, 6 highlights, 7 current, 8 reference)'],
  ['m', 'Cycle comparison mode'],
  ['0', 'Fit to screen'], ['w / h', 'Fit to width / height'], ['9 or z', 'Actual pixels (100%), or back to fit'], ['+ / −', 'Zoom in / out'],
  ['Mouse wheel', 'Zoom at the pointer'], ['Double-click', 'Zoom in 2× or return to fit'], ['Drag', 'Pan the image'],
  ['n / Shift + n', 'Next / previous changed region, and what changed there'], ['i', 'Show or hide the details panel'], ['f', 'Toggle full screen'], ['e', 'Edit the scenario script that made this capture'], ['u', 'UI clean-up prompt (optionally analysed by Claude)'], ['Esc', 'Leave full screen or close a dialog'], ['?', 'Show this list'],
];

export function ShortcutHelp({ enabled, onEnable, onClose }: { enabled: boolean; onEnable: (on: boolean) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const shown = SHORTCUTS.filter(([keys, desc]) => `${keys} ${desc}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Dialog title="Keyboard shortcuts" onClose={onClose}>
      <div className="space-y-3" onKeyDown={(e) => { if (e.key === '?') { e.preventDefault(); onClose(); } }}>
        <Input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search shortcuts" aria-label="Search shortcuts" className="w-full" />
        <Check checked={enabled} onChange={(e) => onEnable(e.target.checked)} label="Use these single-key shortcuts"
          hint="Turn off if you use speech input or press keys by accident. The up and down arrows and Esc always work." />
        <ul>
          {shown.map(([keys, desc]) => (
            <li key={desc} className="flex items-center justify-between gap-4 py-1"><span>{desc}</span><kbd className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-xs">{keys}</kbd></li>
          ))}
          {shown.length === 0 && <li className="text-muted">No shortcut matches.</li>}
        </ul>
      </div>
    </Dialog>
  );
}
