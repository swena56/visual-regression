import { z } from 'zod';
import type { Step } from './steps.js';

/**
 * The table of a scenario. The scenario runs once per row, and steps use its values as `{{row.column}}`. The first column names
 * the row; the name leads the checkpoints of that row (`chess.lobby`), so it has no dots. A column called `tags` is optional: a
 * run that is asked for a tag takes the rows that have it.
 */
export interface ScenarioTable { columns: string[]; rows: string[][] }

export const MAX_ROWS = 300;
/** For the whole table, written as JSON. */
export const MAX_TABLE_CHARS = 500_000;
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const ROW_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export const ScenarioTableSchema = z.object({
  columns: z.array(z.string()).min(1, 'the first line names the columns').max(20, 'at most 20 columns'),
  rows: z.array(z.array(z.string().max(2000, 'a value can have 2000 characters'))).min(1, 'the table needs a row below the names of its columns').max(MAX_ROWS, `at most ${MAX_ROWS} rows`),
}).superRefine((t, ctx) => {
  const say = (message: string) => ctx.addIssue({ code: 'custom', message });
  for (const c of t.columns) if (!COLUMN.test(c)) say(c ? `"${c}" cannot be the name of a column: use letters, digits and underscores` : 'a column has no name');
  if (new Set(t.columns).size !== t.columns.length) say('two columns have the same name');
  const seen = new Set<string>();
  t.rows.forEach((r, i) => {
    const name = r[0] ?? '';
    if (r.length !== t.columns.length) say(`row ${i + 1}${name ? ` ("${name}")` : ''} has ${r.length} values for ${t.columns.length} columns`);
    if (!ROW_NAME.test(name)) say(name ? `"${name.slice(0, 60)}" cannot name a row: use up to 40 letters, digits, dashes and underscores` : `row ${i + 1} has no name in the first column`);
    else if (seen.has(name)) say(`two rows are named "${name}"`);
    seen.add(name);
  });
});

/** Reads a table pasted from a spreadsheet (tabs) or as CSV (commas or semicolons, with quotes where needed). */
export function parseTable(text: string): ScenarioTable {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const first = src.trimStart().split('\n')[0];
  const sep = ['\t', ';', ','].find((s) => first.includes(s)) ?? ',';
  const lines: string[][] = [];
  let line: string[] = [], cell = '', quoted = false, open = false;
  const endCell = () => { line.push(quoted ? cell : cell.trim()); cell = ''; quoted = false; };
  const endLine = () => { endCell(); if (line.some((c) => c !== '')) lines.push(line); line = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (open) {
      if (c !== '"') cell += c;
      else if (src[i + 1] === '"') { cell += '"'; i++; } else open = false;
    } else if (c === '"' && !cell.trim()) { open = quoted = true; cell = ''; } else if (c === sep) endCell();
    else if (c === '\n') endLine();
    else if (!quoted || c.trim()) cell += c;
  }
  endLine();
  const [columns = [], ...rows] = lines;
  // Spreadsheets add empty columns at the end, and leave out empty values there.
  let width = columns.length;
  while (width > 1 && columns[width - 1] === '' && rows.every((r) => !r[width - 1])) width--;
  return { columns: columns.slice(0, width), rows: rows.map((r) => [...r.slice(0, width), ...Array<string>(Math.max(0, width - r.length)).fill(''), ...r.slice(width).filter(Boolean)]) };
}

/** The table as text that `parseTable` reads back. */
export function formatTable(t: ScenarioTable): string {
  const cell = (v: string) => (/[",\t;\n]|^\s|\s$/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
  // The first line decides how the rest is read, so a single column needs no separator of its own.
  return [t.columns, ...t.rows].map((r) => r.map(cell).join(',')).join('\n');
}

export const rowNames = (t: ScenarioTable): string[] => t.rows.map((r) => r[0]);
export const rowValues = (t: ScenarioTable, name: string): Record<string, string> | null => {
  const r = t.rows.find((x) => x[0] === name);
  return r ? Object.fromEntries(t.columns.map((c, i) => [c, r[i]])) : null;
};
/** Names of the rows that have one of these tags. */
export function rowsTagged(t: ScenarioTable, tags: readonly string[]): string[] {
  const at = t.columns.indexOf('tags');
  return at < 0 ? [] : t.rows.filter((r) => r[at].split(/[\s,;]+/).some((x) => tags.includes(x))).map((r) => r[0]);
}
/** Every tag of its rows, in alphabetical order. */
export function tagsOf(t: ScenarioTable): string[] {
  const at = t.columns.indexOf('tags');
  return at < 0 ? [] : [...new Set(t.rows.flatMap((r) => r[at].split(/[\s,;]+/)).filter(Boolean))].sort();
}

export const usesRow = (value: string): boolean => /\{\{row\./.test(value);
/** Puts the values of a row into a text. */
export const fillRow = (value: string, row: Record<string, string>): string => value.replace(/\{\{row\.([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (all, c: string) => (Object.hasOwn(row, c) ? row[c] : all));

/** Whether custom code takes `row` from the run. Code that has a variable of that name keeps its own. */
export const codeUsesRow = (code: string): boolean => /\btypeof row\b/.test(code) || (/\brow\b/.test(code) && !/\b(?:const|let|var|function)\s+row\b/.test(code));

/** A row as scripts get it: asking for a column that is not there fails, instead of typing `undefined` into a page. */
export function strictRow(row: Record<string, string> | null): Record<string, string> {
  return new Proxy({ ...row }, {
    get: (t, name) => {
      if (typeof name !== 'string' || Object.hasOwn(t, name) || name === 'toJSON' || name === 'then') return Reflect.get(t, name);
      if (name in Object.prototype) return Reflect.get(t, name);
      throw new Error(row ? `the table has no column "${name}"` : `row.${name} needs a table, which this scenario does not have`);
    },
  });
}

/** A checkpoint of a scenario with a table is stored as `row.key`. For a scenario without one, or a key from before it had one, the row is empty. */
export function splitKey(key: string, table: ScenarioTable | null): { row: string; key: string } {
  const at = key.indexOf('.');
  return table && at > 0 && table.rows.some((r) => r[0] === key.slice(0, at)) ? { row: key.slice(0, at), key: key.slice(at + 1) } : { row: '', key };
}

/** Fields that name something in the project or the scenario, so they are the same for every row. */
const FIXED = new Set(['key', 'profile', 'group', 'name', 'contentType']);

/** What is wrong with a step's use of the table. `columns` is null for a scenario without one. */
export function rowProblems(step: Step, columns: readonly string[] | null): { field: string; message: string }[] {
  const out: { field: string; message: string }[] = [];
  for (const [field, value] of Object.entries(step)) {
    if (field === 'type' || field === 'note' || field === 'code') continue;
    for (const text of Array.isArray(value) ? value : [value]) {
      if (typeof text !== 'string') continue;
      for (const [all, rest] of text.matchAll(/\{\{\s*row\b([^}]*)\}\}/g)) {
        const column = /^\{\{row\.([A-Za-z_][A-Za-z0-9_]*)\}\}$/.exec(all)?.[1];
        const message = FIXED.has(field) ? `${all} cannot be used here`
          : columns === null ? `${all} needs a table, which this scenario does not have`
            : !column ? `write it as {{row.${/[A-Za-z_][A-Za-z0-9_]*/.exec(rest)?.[0] ?? 'column'}}}`
              : columns.includes(column) ? null : `the table has no column "${column}"`;
        if (message && !out.some((p) => p.field === field && p.message === message)) out.push({ field, message });
      }
    }
  }
  return out;
}
