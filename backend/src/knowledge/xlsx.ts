/**
 * Minimal .xlsx reader (no dependencies): unzips the workbook with node:zlib and reads every
 * sheet's cell values. Enough for the Google Sheets exports the knowledge base is built from:
 * shared and inline strings, rich text, numbers, booleans and cached formula results.
 * Dates come back as Excel serial numbers; callers convert the columns they know are dates.
 */
import { inflateRawSync } from 'node:zlib';

export type CellValue = string | number | boolean | null;

export interface XlsxSheet {
  name: string;
  /** rows[r][c] holds the value of sheet row r + 1, column c + 1 (null when empty). */
  rows: CellValue[][];
}

// ── zip ──────────────────────────────────────────────────────────────────────

function readZipEntries(zip: Buffer): Map<string, Buffer> {
  // End of central directory: signature 0x06054b50, searched from the end (comment ≤ 64 KB).
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a zip file (no end of central directory)');
  const count = zip.readUInt16LE(eocd + 10);
  let p = zip.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt zip central directory');
    const method = zip.readUInt16LE(p + 10);
    const compressedSize = zip.readUInt32LE(p + 20);
    const nameLength = zip.readUInt16LE(p + 28);
    const extraLength = zip.readUInt16LE(p + 30);
    const commentLength = zip.readUInt16LE(p + 32);
    const localOffset = zip.readUInt32LE(p + 42);
    const name = zip.toString('utf8', p + 46, p + 46 + nameLength);
    if (compressedSize === 0xffffffff || localOffset === 0xffffffff) throw new Error('Zip64 is not supported');
    if (zip.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`Corrupt zip entry ${name}`);
    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) entries.set(name, raw);
    else if (method === 8) entries.set(name, inflateRawSync(raw));
    else throw new Error(`Unsupported zip compression method ${method} for ${name}`);
    p += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

// ── xml helpers ──────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, ref: string) => {
    if (ref.startsWith('#x')) return String.fromCodePoint(parseInt(ref.slice(2), 16));
    if (ref.startsWith('#')) return String.fromCodePoint(parseInt(ref.slice(1), 10));
    return ENTITIES[ref] ?? whole;
  });
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = decodeXml(m[2]);
  return out;
}

/** Concatenated text of every <t> element, skipping phonetic runs (<rPh>). */
function textOf(xml: string): string {
  const withoutPhonetic = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let text = '';
  for (const m of withoutPhonetic.matchAll(/<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g)) text += decodeXml(m[1] ?? '');
  return text;
}

function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// ── workbook ─────────────────────────────────────────────────────────────────

export function readXlsx(file: Buffer): XlsxSheet[] {
  const entries = readZipEntries(file);
  const text = (name: string) => entries.get(name)?.toString('utf8');

  const workbook = text('xl/workbook.xml');
  if (!workbook) throw new Error('xl/workbook.xml missing: not an xlsx workbook');

  const targets = new Map<string, string>();
  for (const m of (text('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b[^>]*>/g)) {
    const a = attributes(m[0]);
    if (a.Id && a.Target) targets.set(a.Id, a.Target.replace(/^\/?xl\//, '').replace(/^\//, ''));
  }

  const shared: string[] = [];
  for (const m of (text('xl/sharedStrings.xml') ?? '').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g)) {
    shared.push(m[1] === undefined ? '' : textOf(m[1]));
  }

  const dateStyles = readDateStyles(text('xl/styles.xml') ?? '');

  const sheets: XlsxSheet[] = [];
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const a = attributes(m[0]);
    const target = targets.get(a['r:id'] ?? '');
    const xml = target ? text(`xl/${target}`) : undefined;
    if (!a.name || xml === undefined) continue;
    sheets.push({ name: a.name, rows: readSheet(xml, shared, dateStyles) });
  }
  return sheets;
}

/** Style indexes (cellXfs order) whose number format is a date, so serials can become dates. */
function readDateStyles(styles: string): Set<number> {
  const custom = new Map<number, string>();
  for (const m of styles.matchAll(/<numFmt\b[^>]*>/g)) {
    const a = attributes(m[0]);
    custom.set(Number(a.numFmtId), a.formatCode ?? '');
  }
  const isDateFormat = (id: number) => {
    if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return true;
    const code = custom.get(id);
    // Strip quoted literals and [colour]/[locale] blocks before looking for date tokens.
    return code !== undefined && /[dmy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]/g, ''));
  };
  const out = new Set<number>();
  const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? '';
  let index = 0;
  for (const m of xfs.matchAll(/<xf\b[^>]*>/g)) {
    if (isDateFormat(Number(attributes(m[0]).numFmtId ?? 0))) out.add(index);
    index++;
  }
  return out;
}

function readSheet(xml: string, shared: string[], dateStyles: Set<number>): CellValue[][] {
  const rows: CellValue[][] = [];
  for (const rowMatch of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowNumber = Number(attributes(rowMatch[1]).r);
    const body = rowMatch[2] ?? '';
    const cells: CellValue[] = [];
    for (const c of body.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = attributes(c[1]);
      const inner = c[2] ?? '';
      const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let value: CellValue = null;
      switch (a.t) {
        case 's':
          value = v === undefined ? null : (shared[Number(v)] ?? null);
          break;
        case 'inlineStr':
          value = textOf(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner)?.[1] ?? '');
          break;
        case 'str':
        case 'e':
          value = v === undefined ? null : decodeXml(v);
          break;
        case 'b':
          value = v === undefined ? null : v.trim() === '1';
          break;
        default:
          value = v === undefined || v.trim() === '' ? null : Number(v);
          if (typeof value === 'number' && dateStyles.has(Number(a.s ?? -1))) value = serialToIsoDate(value);
      }
      if (value === '' || value === null) continue;
      const column = a.r ? columnIndex(a.r) : cells.length;
      cells[column] = value;
    }
    if (!cells.length) continue;
    rows[(Number.isFinite(rowNumber) && rowNumber > 0 ? rowNumber : rows.length + 1) - 1] = Array.from(cells, (x) => x ?? null);
  }
  return Array.from(rows, (r) => r ?? []);
}

/** Excel serial date (1900 date system, as Google exports) → YYYY-MM-DD. */
export function serialToIsoDate(serial: number): string {
  const ms = Math.round((serial - 25569) * 86400 * 1000);
  return new Date(ms).toISOString().slice(0, 10);
}
