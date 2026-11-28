/**
 * Source snapshots: every tab of every client sheet saved as a CSV under knowledge/source/,
 * so changes made by LeMans show up as readable diffs and the build runs offline.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'csv-parse/sync';
import { z } from 'zod';

import { readXlsx, type CellValue, type XlsxSheet } from './xlsx.js';

export const SOURCE_KEYS = ['faq', 'menu', 'hours'] as const;
export type SourceKey = (typeof SOURCE_KEYS)[number];

const sourceSchema = z.object({
  title: z.string(),
  sheetId: z.string().regex(/^[\w-]{20,}$/),
  url: z.string().url(),
  note: z.string().optional(),
});
const sourcesSchema = z.object({ faq: sourceSchema, menu: sourceSchema, hours: sourceSchema });
export type SourceInfo = z.infer<typeof sourceSchema>;

const manifestSchema = z.object({
  sources: z.record(
    z.string(),
    z.object({
      sheetId: z.string(),
      downloadedAt: z.string(),
      sha256: z.string(),
      tabs: z.array(z.object({ name: z.string(), file: z.string(), rows: z.number().int().nonnegative() })),
    }),
  ),
});
export type SourceManifest = z.infer<typeof manifestSchema>;

/** A tab read back from its snapshot: rows[r][c] is row r + 1, column c + 1 ('' when empty). */
export interface SnapshotTab {
  name: string;
  file: string;
  rows: string[][];
}

export function readSources(knowledgeDir: string): Record<SourceKey, SourceInfo> {
  return sourcesSchema.parse(JSON.parse(readFileSync(path.join(knowledgeDir, 'sources.json'), 'utf8')));
}

export function exportUrl(sheetId: string): string {
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/export?format=xlsx`;
}

export async function downloadSheet(sheetId: string, fetchFn: typeof fetch = fetch): Promise<Buffer> {
  const res = await fetchFn(exportUrl(sheetId), { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Google Sheets export failed: HTTP ${res.status} (is the sheet shared "anyone with the link"?)`);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.subarray(0, 2).toString('latin1') !== 'PK') {
    throw new Error('Google Sheets export did not return an xlsx file (sign-in page or error page)');
  }
  return body;
}

export function tabFileName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${slug || 'tab'}.csv`;
}

function csvCell(value: CellValue): string {
  if (value === null) return '';
  const s = String(value);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: CellValue[][]): string {
  // Trim trailing empty rows; keep empty rows in between so CSV line N stays sheet row N.
  let last = rows.length - 1;
  while (last >= 0 && !(rows[last] ?? []).some((v) => v !== null)) last--;
  const lines: string[] = [];
  for (let r = 0; r <= last; r++) {
    const row = rows[r] ?? [];
    let end = row.length - 1;
    while (end >= 0 && row[end] === null) end--;
    lines.push(row.slice(0, end + 1).map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

/**
 * Hash of a workbook's cell content (tab names and values). The raw .xlsx bytes change on every
 * download even when nothing was edited, so this is what decides whether a sheet changed.
 */
export function contentHash(sheets: XlsxSheet[]): string {
  return createHash('sha256')
    .update(JSON.stringify(sheets.map((s) => [s.name, toCsv(s.rows)])))
    .digest('hex');
}

/** Writes one workbook's tabs to knowledge/source/<key>/ and returns its manifest entry. */
export function writeSnapshot(knowledgeDir: string, key: SourceKey, sheetId: string, xlsx: Buffer | XlsxSheet[]) {
  const sheets: XlsxSheet[] = Buffer.isBuffer(xlsx) ? readXlsx(xlsx) : xlsx;
  const dir = path.join(knowledgeDir, 'source', key);
  mkdirSync(dir, { recursive: true });
  const tabs: SourceManifest['sources'][string]['tabs'] = [];
  const written = new Set<string>();
  for (const sheet of sheets) {
    let file = tabFileName(sheet.name);
    for (let n = 2; written.has(file); n++) file = tabFileName(`${sheet.name} ${n}`);
    written.add(file);
    writeFileSync(path.join(dir, file), toCsv(sheet.rows), 'utf8');
    const rows = sheet.rows.reduce((n, row, i) => (row.some((v) => v !== null) ? i + 1 : n), 0);
    tabs.push({ name: sheet.name, file: `${key}/${file}`, rows });
  }
  // Tabs deleted in the sheet disappear from the snapshot too.
  for (const old of readdirSync(dir)) if (old.endsWith('.csv') && !written.has(old)) rmSync(path.join(dir, old));
  return {
    sheetId,
    downloadedAt: new Date().toISOString(),
    sha256: contentHash(sheets),
    tabs,
  };
}

export function readManifest(knowledgeDir: string): SourceManifest {
  const file = path.join(knowledgeDir, 'source', 'manifest.json');
  if (!existsSync(file)) return { sources: {} };
  return manifestSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

export function writeManifest(knowledgeDir: string, manifest: SourceManifest): void {
  writeFileSync(path.join(knowledgeDir, 'source', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

export function readSnapshotTabs(knowledgeDir: string, key: SourceKey): SnapshotTab[] {
  const entry = readManifest(knowledgeDir).sources[key];
  if (!entry) throw new Error(`No snapshot for "${key}". Run: npm run kb:sync`);
  return entry.tabs.map((tab) => {
    const csv = readFileSync(path.join(knowledgeDir, 'source', tab.file), 'utf8');
    const rows: string[][] = parse(csv, { relaxColumnCount: true, bom: true, skipEmptyLines: false });
    return { name: tab.name, file: tab.file, rows: rows.map((r) => (r.length === 1 && r[0] === '' ? [] : r)) };
  });
}
