import { useEffect, useMemo, useState } from 'react';
import { formatTable, parseTable, ScenarioTableSchema, tagsOf, type ScenarioTable } from '../../shared/table';
import { api } from '../lib/api';
import { plural } from '../lib/format';
import { Button, Dialog, Field, Loading, Notice, Textarea } from '../ui';

const SHOWN = 5;

/** The table of a scenario, as text. With one, the scenario runs once per row. */
export function TableDialog({ scenario, onSaved, onClose }: { scenario: { id: string; name: string }; onSaved: (message: string) => void; onClose: () => void }) {
  const [saved, setSaved] = useState<ScenarioTable | null | undefined>(undefined);
  const [text, setText] = useState('');
  /** Approved pages from before the scenario had a table. */
  const [approved, setApproved] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ table: ScenarioTable | null }>(`/api/scenarios/${scenario.id}/script`).then((r) => { setSaved(r.table); setText(r.table ? formatTable(r.table) : ''); }, (e: Error) => setError(e.message));
    api<{ current_revision: number; retired_at: string | null }[]>(`/api/references?scenarioId=${scenario.id}`).then((r) => setApproved(r.filter((h) => h.current_revision > 0 && !h.retired_at).length), () => undefined);
  }, [scenario.id]);

  const table = useMemo(() => (text.trim() ? parseTable(text) : null), [text]);
  const problems = useMemo(() => {
    const r = table && ScenarioTableSchema.safeParse(table);
    return r && !r.success ? [...new Set(r.error.issues.map((i) => i.message))] : [];
  }, [table]);
  const tags = table && !problems.length ? tagsOf(table) : [];

  const save = async (next: ScenarioTable | null) => {
    setBusy(true); setError(null);
    try {
      await api(`/api/scenarios/${scenario.id}/table`, { method: 'PUT', body: { table: next } });
      onSaved(next ? `"${scenario.name}" now runs for ${plural(next.rows.length, 'row')}.` : `"${scenario.name}" runs once again.`);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };

  return (
    <Dialog title={`Table of "${scenario.name}"`} size="lg" onClose={onClose}
      description="The scenario runs once for each row, with its own result. The first line names the columns. The first column names the row."
      footer={(
        <>
          {saved && <Button variant="danger-quiet" disabled={busy} onClick={() => void save(null)} className="mr-auto">Remove table</Button>}
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy || !table || problems.length > 0} onClick={() => void save(table)}>Save table</Button>
        </>
      )}>
      {saved === undefined ? !error && <Loading what="the table" /> : (
        <div className="space-y-4">
          <Field label="Rows, copied from a spreadsheet or as CSV" error={problems.slice(0, 3).join('; ') + (problems.length > 3 ? `; and ${problems.length - 3} more` : '')}>
            <Textarea autoFocus rows={9} spellCheck={false} invalid={problems.length > 0} value={text} onChange={(e) => setText(e.target.value)} className="mono w-full" placeholder={'name,path,tags\nhome,/,quick\ncart,/cart?items=2,\nabout,/about,'} />
          </Field>
          {table && !problems.length && (
            <>
              <div className="overflow-x-auto" tabIndex={0} role="group" aria-label="Preview">
                <table className="text-sm">
                  <thead><tr>{table.columns.map((c) => <th key={c} scope="col" className="mono py-1 pr-5 text-left font-medium">{`{{row.${c}}}`}</th>)}</tr></thead>
                  <tbody>{table.rows.slice(0, SHOWN).map((r) => <tr key={r[0]} className="border-t border-line">{r.map((v, i) => <td key={i} className="max-w-64 truncate py-1 pr-5">{v}</td>)}</tr>)}</tbody>
                </table>
              </div>
              <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
                <li>{table.rows.length > SHOWN ? `${plural(table.rows.length, 'row')}, of which the first ${SHOWN} are shown.` : plural(table.rows.length, 'row')}</li>
                <li>Steps use a value as <code className="mono">{`{{row.${table.columns[table.columns.length > 1 ? 1 : 0]}}}`}</code>, in texts, addresses and selectors. Code uses <code className="mono">{`row.${table.columns[table.columns.length > 1 ? 1 : 0]}`}</code>.</li>
                <li>A checkpoint “page” is kept per row, such as <code className="mono">{table.rows[0][0]}.page</code>.</li>
                <li>{tags.length ? `Runs for a tag take only its rows: ${tags.join(', ')}.` : 'With a column named tags, a run can take some rows only.'}</li>
              </ul>
            </>
          )}
          {saved === null && approved > 0 && <Notice tone="info">With a table, every checkpoint gets a new name. The {plural(approved, 'approved page')} of this scenario will be reported as not captured until you retire {approved === 1 ? 'it' : 'them'}.</Notice>}
        </div>
      )}
      {error && <Notice tone="bad" className="mt-4">{error}</Notice>}
    </Dialog>
  );
}
