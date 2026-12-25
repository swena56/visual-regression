import type { Advice } from '../../shared/explanation';

/** Why a page did not settle, and what to do about each cause. */
export function AdviceList({ advice }: { advice: Advice[] }) {
  return (
    <ol className="list-decimal space-y-2 pl-5 text-sm">
      {advice.map((a, i) => (
        <li key={i} className="break-words"><b className="font-medium">{a.what}</b><span className="block text-muted">{a.fix}</span>{a.selector && <code className="mono break-all text-muted">{a.selector}</code>}</li>
      ))}
    </ol>
  );
}
