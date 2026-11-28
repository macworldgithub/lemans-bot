/**
 * Builds knowledge/compiled/*.json from the sheet snapshots (knowledge/source/), the reviewed
 * curation file (knowledge/curation.json), cached caller phrasings (knowledge/expansions.json)
 * and the always-on fact card (knowledge/core.md). Also writes knowledge/REVIEW.md, the
 * data-quality report for LeMans.
 *
 * The client's answer column is the source of truth. Curation only:
 *  - realigns rows whose answer sits next to the wrong question (guarded by a cell check),
 *  - fixes typos and dictation errors and makes lists speakable (guarded by the expected text),
 *  - fills unanswered questions from other client answers ("derived", listed for approval),
 *  - holds back answers that contradict other client answers until LeMans confirms.
 * A guard that no longer matches means LeMans changed the sheet: the fix is skipped, the
 * sheet's new text wins, and the build prints a warning.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  coreFileSchema,
  curationSchema,
  expansionsSchema,
  faqFileSchema,
  hoursFileSchema,
  menuFileSchema,
  tabConfigSchema,
  type CoreFile,
  type Curation,
  type ExcludedRow,
  type Expansions,
  type FaqEntry,
  type FaqFile,
  type HoursDay,
  type HoursFile,
  type MenuFile,
  type MenuItem,
} from './schema.js';
import { readManifest, readSnapshotTabs, type SnapshotTab } from './snapshot.js';

export const COMPILED_DIR = 'compiled';

export interface BuildResult {
  summary: string[];
  warnings: string[];
  faq: FaqFile;
  menu: MenuFile;
  hours: HoursFile;
  core: CoreFile;
}

// ── text helpers ─────────────────────────────────────────────────────────────

const hash = (s: string, n = 12) => createHash('sha256').update(s).digest('hex').slice(0, n);

/** Whitespace, quotes, sentence spacing and the business name, applied to every sheet text. */
export function cleanText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/ /g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .replace(/([a-z])\.([A-Z])/g, '$1. $2')
    .replace(/ ([,.;:!?])/g, '$1')
    .replace(/\bLemans's\b/g, "Le Mans'")
    .replace(/\bLeman's\b/g, 'Le Mans')
    .replace(/\bLe[Mm]ans\b/g, 'Le Mans')
    .trim();
}

/** Comparison key for questions and guards: case, punctuation and spacing do not matter. */
export function compareKey(s: string): string {
  return cleanText(s)
    .toLowerCase()
    .replace(/[^a-z0-9$]+/g, ' ')
    .trim();
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function columnIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function cellAt(tab: SnapshotTab, ref: string): string {
  const m = /^([A-Z]+)(\d+)$/.exec(ref);
  if (!m) return '';
  return tab.rows[Number(m[2]) - 1]?.[columnIndex(m[1])] ?? '';
}

export const questionHash = (q: string) => hash(compareKey(q), 16);

/**
 * Writes a compiled file atomically, and only when its content (ignoring `builtAt`) changed, so a
 * rebuild with nothing new causes no diff and no reload in the agent.
 */
function writeJsonAtomic(file: string, value: { builtAt?: string }) {
  mkdirSync(path.dirname(file), { recursive: true });
  if (existsSync(file)) {
    try {
      const old = JSON.parse(readFileSync(file, 'utf8')) as { builtAt?: string };
      if (JSON.stringify({ ...old, builtAt: '' }) === JSON.stringify({ ...value, builtAt: '' })) return;
    } catch {
      // Unreadable old file: overwrite it.
    }
  }
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

// ── FAQ ──────────────────────────────────────────────────────────────────────

interface FaqBuild {
  file: FaqFile;
  ignoredCells: { tab: string; cell: string; label: string; value: string }[];
  shifts: { tab: string; rows: string; applied: boolean; why: string }[];
  skippedTabs: { tab: string; why: string }[];
  missingPhrasings: number;
}

function buildFaq(knowledgeDir: string, curation: Curation, expansions: Expansions, warnings: string[], builtAt: string): FaqBuild {
  const tabs = readSnapshotTabs(knowledgeDir, 'faq');
  const source = readManifest(knowledgeDir).sources.faq!;
  const entries: FaqEntry[] = [];
  const excluded: ExcludedRow[] = [];
  const ignoredCells: FaqBuild['ignoredCells'] = [];
  const shifts: FaqBuild['shifts'] = [];
  const skippedTabs: FaqBuild['skippedTabs'] = [];
  const usedFixes = new Set<number>();
  const ids = new Set<string>();
  let missingPhrasings = 0;

  for (const tab of tabs) {
    const tabName = tab.name.trim();
    const cfg = curation.tabs[tabName] ?? tabConfigSchema.parse({});
    if (cfg.skip) {
      skippedTabs.push({ tab: tabName, why: cfg.why ?? 'skipped in curation.json' });
      continue;
    }
    if (!curation.tabs[tabName]) warnings.push(`New tab "${tabName}": using column B as the answer. Add it to curation.json.`);
    const topic = cfg.topic ?? tabName;
    const answerCol = columnIndex(cfg.answerColumn);
    const header = /frequently asked question/i.test(tab.rows[0]?.[0] ?? '');

    // Answer row for each question row, after realignment.
    const answerRowOf = new Map<number, number>();
    const consumed = new Set<number>();
    for (const s of cfg.shift) {
      const applied = compareKey(cellAt(tab, s.guard.cell)) === compareKey(s.guard.equals);
      shifts.push({ tab: tabName, rows: `${s.fromRow}–${s.toRow}`, applied, why: s.why });
      if (!applied) {
        warnings.push(
          `${tabName}: realignment of rows ${s.fromRow}-${s.toRow} no longer applies (${s.guard.cell} changed), so each row keeps its own answer. Check the tab and update curation.json.`,
        );
        continue;
      }
      for (let r = s.fromRow; r <= s.toRow; r++) {
        answerRowOf.set(r, r + s.by);
        consumed.add(r + s.by);
      }
    }

    for (let r = header ? 2 : 1; r <= tab.rows.length; r++) {
      const row = tab.rows[r - 1] ?? [];
      const question = cleanText(row[0] ?? '');
      if (!question) continue;

      const shifted = answerRowOf.has(r);
      const answerRow = answerRowOf.get(r) ?? r;
      let sheetAnswer = '';
      if (shifted || !consumed.has(r)) {
        const answerCells = tab.rows[answerRow - 1] ?? [];
        sheetAnswer = cleanText(
          [answerCells[answerCol] ?? '', ...cfg.appendColumns.map((c) => answerCells[columnIndex(c)] ?? '')].filter(Boolean).join('\n'),
        );
      }
      for (const [col, label] of Object.entries(cfg.ignoredColumns)) {
        const value = cleanText(row[columnIndex(col)] ?? '');
        if (value) ignoredCells.push({ tab: tabName, cell: `${col}${r}`, label, value });
      }

      const fixIndex = curation.fixes.findIndex(
        (f) => f.tab === tabName && compareKey(f.q) === compareKey(question) && (f.row === undefined || f.row === r),
      );
      let fix = fixIndex >= 0 ? curation.fixes[fixIndex] : undefined;
      if (fix) {
        usedFixes.add(fixIndex);
        const expect = compareKey(fix.expect);
        const actual = compareKey(sheetAnswer);
        const matches = expect === '' ? actual === '' : actual.startsWith(expect);
        if (!matches) {
          warnings.push(
            `${tabName} row ${r} "${question}": the sheet answer changed since this fix was written, so the sheet's text is used. Review the fix in curation.json.`,
          );
          fix = undefined;
        }
      }

      const ref = `${tabName}!${cfg.answerColumn}${answerRow}`;
      if (fix?.kind === 'skip' || fix?.kind === 'hold') {
        excluded.push({ tab: tabName, row: r, q: question, kind: fix.kind, reason: fix.why, original: sheetAnswer || undefined });
        continue;
      }
      if (!fix && !sheetAnswer) {
        excluded.push({ tab: tabName, row: r, q: question, kind: 'unanswered', reason: shifted || consumed.has(r) ? 'Its answer cell holds the answer to the question above (rows are misaligned).' : 'No answer in the sheet.' });
        continue;
      }

      const q = cleanText(fix?.question ?? question);
      const a = cleanText(fix?.answer ?? sheetAnswer);
      if (/(^|\n)\s*-\s/.test(a)) warnings.push(`${tabName} row ${r}: answer still contains a bullet list; rewrite it as a sentence in curation.json.`);
      // A fix that only rewords the question keeps the client's answer word for word.
      const status: FaqEntry['status'] =
        fix?.kind === 'derived' ? 'derived' : shifted ? 'realigned' : fix?.kind === 'edited' && fix.answer ? 'edited' : 'client';
      const whyParts = [
        shifted ? `Realigned: the answer was in row ${answerRow}, next to the wrong question.` : '',
        fix?.why ?? '',
      ].filter(Boolean);

      let id = `${slug(topic)}-${questionHash(q).slice(0, 6)}`;
      if (ids.has(id)) id = `${id}-r${r}`;
      ids.add(id);

      const expansion = expansions[questionHash(q)];
      if (!expansion) missingPhrasings++;
      entries.push({
        id,
        topic,
        tab: tabName,
        row: r,
        q: q.replace(/\n/g, ' '),
        a: a.replace(/\n/g, ' '),
        alt: [...(expansion?.alt ?? []), ...(expansion?.concrete ?? [])],
        keywords: expansion?.keywords ?? [],
        status,
        ref: fix?.kind === 'derived' && fix.sources?.length ? fix.sources.join('; ') : ref,
        ...(status !== 'client' && sheetAnswer ? { original: sheetAnswer.replace(/\n/g, ' ') } : {}),
        ...(whyParts.length ? { why: whyParts.join(' ') } : {}),
      });
    }
  }

  curation.fixes.forEach((f, i) => {
    if (!usedFixes.has(i)) warnings.push(`curation.json fix for ${f.tab} "${f.q}" matched no question (renamed or removed in the sheet?).`);
  });
  if (missingPhrasings) warnings.push(`${missingPhrasings} questions have no caller phrasings yet: run npm run kb:expand.`);

  const body = { entries, excluded };
  const file = faqFileSchema.parse({
    version: hash(JSON.stringify(body)),
    builtAt,
    source: { sheetId: source.sheetId, downloadedAt: source.downloadedAt },
    ...body,
  });
  return { file, ignoredCells, shifts, skippedTabs, missingPhrasings };
}

// ── menu ─────────────────────────────────────────────────────────────────────

const DIETARY = /^(vegetarian|vegan|halal|gluten[- ]free|dairy[- ]free|vegetarian option)$/i;

function headerIndex(header: string[], pattern: RegExp): number {
  return header.findIndex((h) => pattern.test(h));
}

function buildMenu(knowledgeDir: string, warnings: string[], builtAt: string): MenuFile {
  const tabs = readSnapshotTabs(knowledgeDir, 'menu');
  const source = readManifest(knowledgeDir).sources.menu!;
  const items: MenuItem[] = [];
  const notes: MenuFile['notes'] = [];
  for (const tab of tabs) {
    const header = (tab.rows[0] ?? []).map((h) => h.toLowerCase());
    const price = headerIndex(header, /price/);
    if (price >= 0) {
      const cat = headerIndex(header, /category/);
      const name = headerIndex(header, /item/);
      const desc = headerIndex(header, /description|ingredient/);
      const diet = headerIndex(header, /dietary|notes/);
      tab.rows.slice(1).forEach((row, i) => {
        const itemName = cleanText(row[name] ?? '');
        if (!itemName) return;
        const value = Number(String(row[price] ?? '').replace(/[$,\s]/g, ''));
        if (!Number.isFinite(value)) {
          warnings.push(`Menu "${itemName}" (row ${i + 2}) has no usable price.`);
          return;
        }
        const parts = cleanText(row[diet] ?? '').split(/\s*;\s*/).filter(Boolean);
        const category = cleanText(row[cat] ?? 'Other');
        items.push({
          id: `${slug(category)}-${slug(itemName)}`,
          category,
          name: itemName,
          ...(cleanText(row[desc] ?? '') ? { description: cleanText(row[desc] ?? '') } : {}),
          price: value,
          dietary: parts.filter((p) => DIETARY.test(p)).map((p) => p.toLowerCase()),
          notes: parts.filter((p) => !DIETARY.test(p)),
        });
      });
    } else if (headerIndex(header, /applies/) >= 0) {
      const applies = headerIndex(header, /applies/);
      const item = headerIndex(header, /item/);
      const details = headerIndex(header, /detail/);
      for (const row of tab.rows.slice(1)) {
        const d = cleanText(row[details] ?? '');
        if (d) notes.push({ appliesTo: cleanText(row[applies] ?? ''), item: cleanText(row[item] ?? ''), details: d });
      }
    } else {
      warnings.push(`Menu tab "${tab.name}" was not recognised (no Price or Applies To column).`);
    }
  }
  const body = { items, notes };
  return menuFileSchema.parse({
    version: hash(JSON.stringify(body)),
    builtAt,
    source: { sheetId: source.sheetId, downloadedAt: source.downloadedAt },
    ...body,
  });
}

// ── hours ────────────────────────────────────────────────────────────────────

const HOLIDAYS: [RegExp, string][] = [
  [/new ?years? eve/i, "New Year's Eve"],
  [/new ?years? day/i, "New Year's Day"],
  [/aus(tralia)? day/i, 'Australia Day'],
  [/labou?r day/i, 'Labour Day'],
  [/good friday/i, 'Good Friday'],
  [/easter saturday/i, 'Easter Saturday'],
  [/easter sunday/i, 'Easter Sunday'],
  [/easter monday/i, 'Easter Monday'],
  [/anzac/i, 'Anzac Day'],
  [/king'?s birthday/i, "King's Birthday"],
  [/day before melbourne cup/i, 'Day before Melbourne Cup'],
  [/melbourne cup/i, 'Melbourne Cup Day'],
  [/friday before afl g/i, 'Friday before the AFL Grand Final'],
  [/christmas eve/i, 'Christmas Eve'],
  [/christmas day/i, 'Christmas Day'],
  [/boxing day/i, 'Boxing Day'],
];

/** Notes in the calendar that callers may hear; everything else is internal and dropped. */
function publicNotes(raw: string): { label?: string; note?: string; internal: boolean } {
  const text = cleanText(raw);
  if (!text) return { internal: false };
  for (const [re, label] of HOLIDAYS) if (re.test(text)) return { label, internal: false };
  const capital = (w: string) => w[0].toUpperCase() + w.slice(1).toLowerCase();
  const opensAt = /^((?:penrite|rookie|lakeside)(?:\s*(?:and|\+)\s*(?:penrite|rookie|lakeside))*)\s+open (?:at|from) (\d{1,2}(?::\d{2})?\s*(?:am|pm))/i.exec(text);
  if (opensAt) {
    const tracks = opensAt[1].split(/\s*(?:and|\+)\s*/i).map(capital).join(' and ');
    return { note: `${tracks} ${tracks.includes(' and ') ? 'tracks' : 'track'} open at ${opensAt[2].replace(/\s+/g, '').toLowerCase()}`, internal: false };
  }
  const openTrack = /^open (penrite|rookie|lakeside)$/i.exec(text);
  if (openTrack) return { note: `${capital(openTrack[1])} track open`, internal: false };
  if (/school hol|term \d|school (term|starts)|term resumes/i.test(text)) {
    return { note: text.toLowerCase().replace(/hols/, 'holidays').replace(/^\w/, (c) => c.toUpperCase()), internal: false };
  }
  return { internal: true };
}

function to24h(hour: string, minute: string | undefined, meridiem: string): string {
  let h = Number(hour) % 12;
  if (meridiem.toUpperCase() === 'PM') h += 12;
  return `${String(h).padStart(2, '0')}:${minute ?? '00'}`;
}

export function parseHoursText(raw: string): Pick<HoursDay, 'closed' | 'opens' | 'closes' | 'closesNextDay'> | undefined {
  const text = raw.trim();
  if (/^closed$/i.test(text)) return { closed: true };
  const m = /^(\d{1,2})(?:[:;.](\d{2}))?\s*(AM|PM)\s*[-–]\s*(\d{1,2})(?:[:;.](\d{2}))?\s*(AM|PM)$/i.exec(text);
  if (!m) return undefined;
  const opens = to24h(m[1], m[2], m[3]);
  let closes = to24h(m[4], m[5], m[6]);
  const closesNextDay = closes <= opens;
  if (closes === '24:00') closes = '00:00';
  return { closed: false, opens, closes, ...(closesNextDay ? { closesNextDay } : {}) };
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

interface HoursBuild {
  file: HoursFile;
  internalNotes: number;
  differences: { tab: string; date: string; theirs: string; used: string; usedTab: string }[];
}

/** Whether a DAY cell ("Thurs", "Tue", "Saturday") names the weekday of `date`; two letters tell them apart. */
function dayMatches(dayCell: string, date: string): boolean {
  const weekday = WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
  return dayCell.trim().toLowerCase().slice(0, 2) === weekday.slice(0, 2);
}

function buildHours(knowledgeDir: string, warnings: string[], builtAt: string, now: Date, timezone: string): HoursBuild {
  const tabs = readSnapshotTabs(knowledgeDir, 'hours');
  const source = readManifest(knowledgeDir).sources.hours!;
  const currentYear = Number(new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric' }).format(now));
  const tabInfo: HoursFile['tabs'] = [];
  const days = new Map<string, HoursDay>();
  const dayTab = new Map<string, string>();
  const rejected: { tab: string; rows: Map<string, string> }[] = [];
  let internalNotes = 0;

  for (const tab of tabs) {
    const name = tab.name.trim();
    const header = (tab.rows[0] ?? []).map((h) => h.toLowerCase());
    const dateCol = headerIndex(header, /^date/);
    const dayCol = headerIndex(header, /^day/);
    const hoursCol = headerIndex(header, /hours/);
    const notesCol = headerIndex(header, /^notes/);
    if (!/^\d{4}$/.test(name) || dateCol < 0 || hoursCol < 0) {
      tabInfo.push({ name, used: false, reason: 'not a year tab with DATE and OPERATING HOURS columns' });
      continue;
    }
    const rows = tab.rows.slice(1).filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r[dateCol] ?? ''));
    if (!rows.length) {
      tabInfo.push({ name, used: false, reason: 'no dates' });
      continue;
    }
    if (Number(name) < currentYear) {
      tabInfo.push({ name, used: false, reason: 'past year' });
      continue;
    }
    // A new year's tab usually starts as a copy of the last one. Rows still dated in another year are
    // never used, only compared with that year's own tab, so the client sees where the two disagree.
    const inYear = rows.filter((r) => r[dateCol]!.startsWith(name));
    const otherYears = rows.filter((r) => !r[dateCol]!.startsWith(name));
    if (otherYears.length) rejected.push({ tab: name, rows: new Map(otherYears.map((r) => [r[dateCol]!, (r[hoursCol] ?? '').trim()])) });
    if (!inYear.length) {
      const years = [...new Set(rows.map((r) => r[dateCol]!.slice(0, 4)))].join(', ');
      tabInfo.push({ name, used: false, reason: `its dates are in ${years}, not ${name} (looks like a copy of the ${years} tab); no ${name} hours yet` });
      continue;
    }
    // New dates over copied rows: the DAY column still names last year's weekdays, and the hours
    // beside them belong to those weekdays. Quoting them would give Friday hours on Saturdays.
    const wrongDay = (r: string[]) => dayCol >= 0 && Boolean(r[dayCol]?.trim()) && !dayMatches(r[dayCol]!, r[dateCol]!);
    const wrongDays = inYear.filter(wrongDay).length;
    if (wrongDays > inYear.length / 2) {
      tabInfo.push({
        name,
        used: false,
        reason: `its DAY column names a different weekday from the date on ${wrongDays} of ${inYear.length} rows (looks like copied rows with new dates); no ${name} hours until the days and hours are filled in`,
      });
      continue;
    }
    let bad = 0;
    for (const r of inYear) {
      const date = r[dateCol]!;
      if (wrongDay(r)) {
        bad++;
        warnings.push(`Hours ${date}: DAY says "${r[dayCol]}" but the date is a ${WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()]}; Chloe will not quote that day.`);
        continue;
      }
      const parsed = parseHoursText(r[hoursCol] ?? '');
      if (!parsed) {
        bad++;
        warnings.push(`Hours ${date}: "${r[hoursCol] ?? ''}" is not a recognised time range; Chloe will not quote that day.`);
        continue;
      }
      const n = publicNotes(notesCol >= 0 ? (r[notesCol] ?? '') : '');
      if (n.internal) internalNotes++;
      if (days.has(date)) {
        warnings.push(`Hours ${date} appears in more than one tab; the first one is used.`);
        continue;
      }
      days.set(date, { date, ...parsed, ...(n.label ? { label: n.label } : {}), ...(n.note ? { note: n.note } : {}) });
      dayTab.set(date, name);
    }
    const ignored = otherYears.length ? `; ${otherYears.length} rows dated in another year ignored` : '';
    tabInfo.push({ name, used: true, reason: `${inYear.length - bad} days${bad ? `, ${bad} not quoted` : ''}${ignored}` });
  }

  const sorted = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (!sorted.length) throw new Error('The hours calendar has no usable days for this year or later.');

  const describe = (d?: HoursDay) => (!d ? '' : d.closed ? 'CLOSED' : `${d.opens}-${d.closes}`);
  const differences: HoursBuild['differences'] = [];
  for (const r of rejected) {
    for (const [date, theirs] of r.rows) {
      const used = days.get(date);
      const parsed = parseHoursText(theirs);
      if (used && parsed && describe({ date, ...parsed } as HoursDay) !== describe(used)) {
        differences.push({ tab: r.tab, date, theirs, used: describe(used), usedTab: dayTab.get(date)! });
      }
    }
  }

  const body = { timezone, coverage: { start: sorted[0].date, end: sorted.at(-1)!.date }, tabs: tabInfo, days: sorted };
  return {
    file: hoursFileSchema.parse({
      version: hash(JSON.stringify(body)),
      builtAt,
      source: { sheetId: source.sheetId, downloadedAt: source.downloadedAt },
      ...body,
    }),
    internalNotes,
    differences,
  };
}

// ── core facts ───────────────────────────────────────────────────────────────

function buildCore(knowledgeDir: string, faq: FaqFile, warnings: string[], builtAt: string): CoreFile {
  const markdown = readFileSync(path.join(knowledgeDir, 'core.md'), 'utf8');
  const previous = (() => {
    try {
      return coreFileSchema.parse(JSON.parse(readFileSync(path.join(knowledgeDir, COMPILED_DIR, 'core.json'), 'utf8')));
    } catch {
      return undefined;
    }
  })();
  const refs: CoreFile['refs'] = [];
  for (const m of markdown.matchAll(/<!--\s*src:\s*([^|]+?)\s*\|\s*([\s\S]+?)\s*-->/g)) {
    const ref = `${m[1]} | ${m[2]}`;
    const entry = faq.entries.find((e) => e.tab === m[1].trim() && compareKey(e.q) === compareKey(m[2]));
    if (!entry) {
      warnings.push(`core.md cites "${ref}", which is not an answered question any more. Re-check that line.`);
      refs.push({ ref });
      continue;
    }
    const answerHash = hash(entry.a);
    const before = previous?.refs.find((r) => r.ref === ref)?.answerHash;
    if (before && before !== answerHash) {
      warnings.push(`core.md: the answer behind "${ref}" changed in the sheet. Re-check the facts that cite it.`);
    }
    refs.push({ ref, id: entry.id, answerHash });
  }
  const text = markdown
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return coreFileSchema.parse({ version: hash(text), builtAt, text, refs });
}

// ── review report ────────────────────────────────────────────────────────────

function mdCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function writeReview(
  knowledgeDir: string,
  curation: Curation,
  faq: FaqBuild,
  menu: MenuFile,
  hours: HoursBuild,
  warnings: string[],
  builtAt: string,
) {
  const e = faq.file.entries;
  const count = (s: FaqEntry['status']) => e.filter((x) => x.status === s).length;
  const ex = faq.file.excluded;
  const lines: string[] = [];
  const p = (s = '') => lines.push(s);

  const builtOn = new Intl.DateTimeFormat('en-AU', { timeZone: hours.file.timezone, dateStyle: 'long' }).format(new Date(builtAt));
  p('# Knowledge base review');
  p();
  p(`Generated by \`npm run kb:build\` on ${builtOn}. Do not edit by hand: change the Google Sheets or \`knowledge/curation.json\`, then rebuild.`);
  p();
  p('## Summary');
  p();
  p('| | Count |');
  p('|---|---|');
  p(`| Questions Chloe can answer | ${e.length} |`);
  p(`| Answered word for word from the sheet | ${count('client')} |`);
  p(`| Answer moved to the right question (sheet rows were misaligned) | ${count('realigned')} |`);
  p(`| Answer lightly corrected (typos, dictation errors, lists made speakable) | ${count('edited')} |`);
  p(`| Answer filled in from other answers in the sheet (please approve) | ${count('derived')} |`);
  p(`| Questions with no answer in the sheet | ${ex.filter((x) => x.kind === 'unanswered').length} |`);
  p(`| Answers held back until LeMans confirms | ${ex.filter((x) => x.kind === 'hold').length} |`);
  p(`| Menu items / menu notes | ${menu.items.length} / ${menu.notes.length} |`);
  p(`| Days in the opening-hours calendar | ${hours.file.days.length} (${hours.file.coverage.start} to ${hours.file.coverage.end}) |`);
  p();

  p('## Problems found in the sheets');
  p();
  for (const s of faq.shifts) {
    p(`- **${s.tab}, rows ${s.rows}**: ${s.why} ${s.applied ? 'Chloe reads each answer from the correct row.' : '**The realignment no longer applies; check this tab.**'}`);
  }
  for (const t of faq.skippedTabs) p(`- **${t.tab}** tab skipped: ${t.why}`);
  const ignored = new Map<string, typeof faq.ignoredCells>();
  for (const c of faq.ignoredCells) ignored.set(`${c.tab}|${c.label}`, [...(ignored.get(`${c.tab}|${c.label}`) ?? []), c]);
  for (const [key, cells] of ignored) {
    const [tab, label] = key.split('|');
    const sample = cells.slice(0, 3).map((c) => `${c.cell} "${c.value.length > 60 ? `${c.value.slice(0, 57)}...` : c.value}"`).join(', ');
    p(`- **${tab}**: ${cells.length} cell(s) in the ${label} column are not used as answers (${sample}${cells.length > 3 ? ', ...' : ''}).`);
  }
  for (const t of hours.file.tabs.filter((t) => !t.used && t.reason !== 'past year')) p(`- **Hours tab "${t.name}"** not used: ${t.reason}.`);
  if (hours.differences.length) {
    const d = hours.differences.map((x) => `${x.date}: "${x.tab}" tab says ${x.theirs}, "${x.usedTab}" tab says ${x.used}`).join('; ');
    p(`- **Hours**: rows dated in another year's tab disagree with that year's own tab on ${hours.differences.length} day(s) (${d}). Chloe uses the year tab that matches the dates.`);
  }
  p(
    `- **Hours**: internal staff notes are never read to callers: the whole "HOW ADJUSTED IN RF" column${hours.internalNotes ? `, and ${hours.internalNotes} booking remark(s) in the NOTES column (for example "party after hours already booked")` : ''}. Holiday names, school-holiday markers and track notes ("Penrite and Rookie tracks open at 5pm") are kept.`,
  );
  p();

  if (curation.conflicts.length) {
    p('## Answers that contradict each other (please confirm)');
    p();
    p('| Topic | What the sheet says | What Chloe does now |');
    p('|---|---|---|');
    for (const c of curation.conflicts) p(`| ${mdCell(c.topic)} | ${mdCell(c.detail)} | ${mdCell(c.handling)} |`);
    p();
  }

  const unanswered = ex.filter((x) => x.kind === 'unanswered');
  if (unanswered.length) {
    p('## Questions with no answer (please fill in the sheet)');
    p();
    p('Chloe will not guess these; she says she cannot confirm and offers the email or the team.');
    p();
    p('| Tab | Row | Question | Note |');
    p('|---|---|---|---|');
    for (const x of unanswered) p(`| ${x.tab} | ${x.row} | ${mdCell(x.q)} | ${mdCell(x.reason)} |`);
    p();
  }

  const held = ex.filter((x) => x.kind === 'hold');
  if (held.length) {
    p('## Answers held back (please confirm)');
    p();
    p('| Tab | Row | Question | Why |');
    p('|---|---|---|---|');
    for (const x of held) p(`| ${x.tab} | ${x.row} | ${mdCell(x.q)} | ${mdCell(x.reason)} |`);
    p();
  }

  if (curation.gaps.length) {
    p('## Things callers ask that the sheets do not cover yet');
    p();
    for (const g of curation.gaps) p(`- **${g.topic}**: ${g.detail}`);
    p();
  }

  const changed = e.filter((x) => x.status !== 'client');
  if (changed.length) {
    p('## Answers Chloe gives that differ from the sheet text');
    p();
    p('Every change keeps the meaning of the client\'s answer unless the note says otherwise.');
    p();
    for (const status of ['realigned', 'derived', 'edited'] as const) {
      const group = changed.filter((x) => x.status === status);
      if (!group.length) continue;
      p(`### ${status === 'realigned' ? 'Realigned' : status === 'derived' ? 'Filled in from other answers' : 'Corrected'} (${group.length})`);
      p();
      for (const x of group) {
        p(`- **${x.tab} row ${x.row}: ${x.q}**`);
        if (x.original) p(`  - Sheet: ${x.original}`);
        p(`  - Chloe: ${x.a}`);
        if (x.why) p(`  - Why: ${x.why}${x.status === 'derived' ? ` (from ${x.ref})` : ''}`);
      }
      p();
    }
  }

  if (warnings.length) {
    p('## Build warnings');
    p();
    for (const w of warnings) p(`- ${w}`);
    p();
  }
  const file = path.join(knowledgeDir, 'REVIEW.md');
  const text = lines.join('\n');
  // Same report apart from the date line: leave the file alone (no diff from a no-op rebuild).
  const body = (s: string) => s.replace(/^Generated by .*$/m, '');
  if (existsSync(file) && body(readFileSync(file, 'utf8')) === body(text)) return;
  writeFileSync(file, text, 'utf8');
}

// ── entry point ──────────────────────────────────────────────────────────────

export function buildKnowledge(knowledgeDir: string, options: { now?: Date; timezone?: string } = {}): BuildResult {
  const now = options.now ?? new Date();
  const timezone = options.timezone ?? 'Australia/Melbourne';
  const builtAt = now.toISOString();
  const warnings: string[] = [];
  const curation = curationSchema.parse(JSON.parse(readFileSync(path.join(knowledgeDir, 'curation.json'), 'utf8')));
  const expansionsFile = path.join(knowledgeDir, 'expansions.json');
  const expansions = existsSync(expansionsFile) ? expansionsSchema.parse(JSON.parse(readFileSync(expansionsFile, 'utf8'))) : {};

  const faq = buildFaq(knowledgeDir, curation, expansions, warnings, builtAt);
  const menu = buildMenu(knowledgeDir, warnings, builtAt);
  const hours = buildHours(knowledgeDir, warnings, builtAt, now, timezone);
  const core = buildCore(knowledgeDir, faq.file, warnings, builtAt);

  const out = path.join(knowledgeDir, COMPILED_DIR);
  // Semantic vectors are written by kb:embed (needs the API); keyword search works without them.
  const vectorsFile = path.join(out, 'vectors.json');
  if (existsSync(vectorsFile)) {
    const owners = new Set((JSON.parse(readFileSync(vectorsFile, 'utf8')) as { items: { entry: string }[] }).items.map((i) => i.entry));
    const missing = faq.file.entries.filter((e) => !owners.has(e.id)).length;
    if (missing) warnings.push(`${missing} questions have no semantic vectors yet: run npm run kb:embed (keyword search is used until then).`);
  } else {
    warnings.push('No semantic vectors yet: run npm run kb:embed (keyword search is used until then).');
  }
  writeJsonAtomic(path.join(out, 'faq.json'), faq.file);
  writeJsonAtomic(path.join(out, 'menu.json'), menu);
  writeJsonAtomic(path.join(out, 'hours.json'), hours.file);
  writeJsonAtomic(path.join(out, 'core.json'), core);
  writeReview(knowledgeDir, curation, faq, menu, hours, warnings, builtAt);

  const e = faq.file.entries;
  const summary = [
    `FAQ: ${e.length} answerable questions (${e.filter((x) => x.status === 'client').length} verbatim, ${e.filter((x) => x.status === 'realigned').length} realigned, ${e.filter((x) => x.status === 'edited').length} corrected, ${e.filter((x) => x.status === 'derived').length} derived); ${faq.file.excluded.length} excluded`,
    `Menu: ${menu.items.length} items, ${menu.notes.length} notes`,
    `Hours: ${hours.file.days.length} days ${hours.file.coverage.start} to ${hours.file.coverage.end}; tabs used: ${hours.file.tabs.filter((t) => t.used).map((t) => t.name).join(', ')}`,
    `Core facts: ${core.text.length} characters, ${core.refs.length} source references`,
    `Wrote knowledge/compiled/*.json and knowledge/REVIEW.md`,
  ];
  return { summary, warnings, faq: faq.file, menu, hours: hours.file, core };
}
