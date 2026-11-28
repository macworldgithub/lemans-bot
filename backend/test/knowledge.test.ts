import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { buildKnowledge, cleanText, parseHoursText } from '../src/knowledge/build.js';
import { KnowledgeBase } from '../src/knowledge/index.js';
import { toCsv, writeManifest } from '../src/knowledge/snapshot.js';
import { readXlsx } from '../src/knowledge/xlsx.js';
import { KNOWLEDGE_DIR } from '../src/paths.js';

const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kb-test-'));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe('xlsx reader', () => {
  const sheets = readXlsx(readFileSync(path.join(import.meta.dirname, 'fixtures', 'tiny.xlsx')));

  it('reads every tab with shared, rich and multi-line text, numbers, booleans and dates', () => {
    expect(sheets.map((s) => s.name)).toEqual(['Q & A ', '2026', 'Empty']);
    const qa = sheets[0].rows;
    expect(qa[0]).toEqual(['Frequently Asked Question', 'Answer']);
    expect(qa[1][1]).toBe('Yes, "birthday" cakes & lolly bags.\n- one\n- two');
    expect(qa[2][1]).toBe('Bold part end');
    expect(qa[3]).toEqual([]); // empty row 4 keeps its place
    expect(qa[4]).toEqual(['Price', 24, 2.5]);
    expect(qa[5]).toEqual(['Flag', true]);
    expect(sheets[1].rows[1]).toEqual(['2026-01-01', 'Thurs', '12PM - 7:30PM']);
    expect(sheets[1].rows[2]).toEqual(['2026-12-25', null, 'CLOSED']);
    expect(sheets[2].rows).toEqual([]);
  });

  it('writes CSV snapshots that keep row numbers and quote text safely', () => {
    const csv = toCsv(sheets[0].rows);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('Frequently Asked Question,Answer');
    expect(csv).toContain('"Yes, ""birthday"" cakes & lolly bags.\n- one\n- two"');
    expect(csv).toContain('\n\nPrice,24,2.5\n'); // row 4 stays an empty line
  });
});

describe('knowledge build', () => {
  it('cleans sheet text without changing its meaning', () => {
    expect(cleanText('  Yes.we have coveralls.However   bring clothes ')).toBe('Yes.we have coveralls. However bring clothes');
    expect(cleanText("Lemans's main academy at Leman's Driver Academy, LeMans")).toBe("Le Mans' main academy at Le Mans Driver Academy, Le Mans");
    expect(cleanText('email customerservice@lemansgokarts.com.au')).toBe('email customerservice@lemansgokarts.com.au');
  });

  it('parses the calendar time ranges, including typos', () => {
    expect(parseHoursText('10AM - 11PM')).toEqual({ closed: false, opens: '10:00', closes: '23:00' });
    expect(parseHoursText('3:15PM - 10PM')).toEqual({ closed: false, opens: '15:15', closes: '22:00' });
    expect(parseHoursText('10;30AM - 10PM')).toEqual({ closed: false, opens: '10:30', closes: '22:00' });
    expect(parseHoursText('12PM - 7:30PM')).toEqual({ closed: false, opens: '12:00', closes: '19:30' });
    expect(parseHoursText('CLOSED')).toEqual({ closed: true });
    expect(parseHoursText('open????')).toBeUndefined();
  });

  it('compiled files match the sheet snapshots and curation (run npm run kb:build if this fails)', () => {
    const dir = tempDir();
    cpSync(KNOWLEDGE_DIR, dir, { recursive: true });
    const committed = JSON.parse(readFileSync(path.join(KNOWLEDGE_DIR, 'compiled', 'faq.json'), 'utf8'));
    const result = buildKnowledge(dir);
    expect(result.warnings).toEqual([]);
    expect(result.faq.entries).toEqual(committed.entries);
    expect(result.faq.excluded).toEqual(committed.excluded);
  });

  it('applies a curation fix only while the sheet still says what the fix expects', () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, 'source', 'faq'), { recursive: true });
    mkdirSync(path.join(dir, 'source', 'menu'), { recursive: true });
    mkdirSync(path.join(dir, 'source', 'hours'), { recursive: true });
    writeFileSync(
      path.join(dir, 'source', 'faq', 'karts.csv'),
      'Frequently Asked Question,Answer\nWhat karts are there?,Label\nHow old for super karts?,Super carts and sprint carts.\nIs it fun?,You must be 18 for supercars.\nCan I wear thongs?,No.\n',
    );
    writeFileSync(path.join(dir, 'source', 'menu', 'food.csv'), 'Category,Food Item,Description,Price (AUD),Dietary\nPizzas,Margherita,Cheese,20,Vegetarian\n');
    writeFileSync(path.join(dir, 'source', 'hours', '2099.csv'), 'DATE,DAY,OPERATING HOURS,NOTES\n2099-01-01,Thu,10AM - 5PM,NEW YEARS DAY\n');
    const tab = (name: string, file: string, rows: number) => ({ name, file, rows });
    const src = (tabs: ReturnType<typeof tab>[]) => ({ sheetId: 'x'.repeat(30), downloadedAt: '2099-01-01T00:00:00Z', sha256: 'x', tabs });
    writeManifest(dir, {
      sources: {
        faq: src([tab('Karts', 'faq/karts.csv', 5)]),
        menu: src([tab('Food', 'menu/food.csv', 2)]),
        hours: src([tab('2099', 'hours/2099.csv', 2)]),
      },
    });
    writeFileSync(path.join(dir, 'core.md'), `# Core\n${'- A long enough core fact line.\n'.repeat(5)}<!-- src: Karts | Can I wear thongs? -->\n`);
    const curation = {
      tabs: {
        Karts: {
          topic: 'Go karting',
          shift: [{ fromRow: 2, toRow: 3, by: 1, guard: { cell: 'B2', equals: 'Label' }, why: 'misaligned' }],
        },
      },
      fixes: [
        { tab: 'Karts', q: 'What karts are there?', kind: 'edited', expect: 'Super carts', answer: 'Super karts and sprint karts.', why: 'karts' },
        { tab: 'Karts', q: 'Can I wear thongs?', kind: 'edited', expect: 'Yes', answer: 'Yes, any shoes.', why: 'stale on purpose' },
      ],
    };
    writeFileSync(path.join(dir, 'curation.json'), JSON.stringify(curation));

    const r = buildKnowledge(dir, { now: new Date('2099-01-01T00:00:00Z') });
    const byQ = Object.fromEntries(r.faq.entries.map((e) => [e.q, e]));
    // Rows 2-3 take the answer one row below; the guard cell matched.
    expect(byQ['What karts are there?']).toMatchObject({ a: 'Super karts and sprint karts.', status: 'realigned', ref: 'Karts!B3' });
    expect(byQ['How old for super karts?']).toMatchObject({ a: 'You must be 18 for supercars.', status: 'realigned' });
    // Row 4's own answer was used by row 3, so it has none.
    expect(r.faq.excluded).toContainEqual(expect.objectContaining({ q: 'Is it fun?', kind: 'unanswered' }));
    // The sheet no longer says what the second fix expects: the client's text wins, with a warning.
    expect(byQ['Can I wear thongs?']).toMatchObject({ a: 'No.', status: 'client' });
    expect(r.warnings.some((w) => w.includes('Can I wear thongs?') && w.includes('changed'))).toBe(true);
    expect(r.hours.days).toEqual([{ date: '2099-01-01', closed: false, opens: '10:00', closes: '17:00', label: "New Year's Day" }]);
    expect(r.menu.items[0]).toMatchObject({ name: 'Margherita', price: 20, dietary: ['vegetarian'] });
    expect(readFileSync(path.join(dir, 'REVIEW.md'), 'utf8')).toContain('Questions with no answer');

    // When the client fixes the misalignment, the shift switches itself off.
    writeFileSync(
      path.join(dir, 'source', 'faq', 'karts.csv'),
      'Frequently Asked Question,Answer\nWhat karts are there?,Super carts and sprint carts.\nHow old for super karts?,18.\nIs it fun?,Yes.\nCan I wear thongs?,No.\n',
    );
    const fixed = buildKnowledge(dir, { now: new Date('2099-01-01T00:00:00Z') });
    expect(fixed.faq.entries.find((e) => e.q === 'How old for super karts?')).toMatchObject({ a: '18.', status: 'client' });
    expect(fixed.warnings.some((w) => w.includes('realignment of rows 2-3 no longer applies'))).toBe(true);
  });

  describe('2027 hours, once LeMans fills in the 2027 tab', () => {
    // Today the "2027" tab is a copy of the 2026 tab (2026 dates). These are the ways it can be filled in.
    const now = new Date('2026-11-28T03:00:00Z');
    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const datesOf = (year: number) => {
      const out: string[] = [];
      for (let d = new Date(Date.UTC(year, 0, 1)); d.getUTCFullYear() === year; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
      return out;
    };
    const row2027 = (date: string) => {
      const day = DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];
      if (date === '2027-01-01') return `${date},${day},CLOSED,NEW YEARS DAY`;
      return `${date},${day},${day === 'Sat' || day === 'Sun' ? '10AM - 11PM' : '12PM - 10PM'}`;
    };
    const header = 'DATE,DAY,OPERATING HOURS,NOTES,HOW ADJUSTED IN RF';
    const withTab2027 = (csv: string) => {
      const dir = tempDir();
      cpSync(KNOWLEDGE_DIR, dir, { recursive: true });
      writeFileSync(path.join(dir, 'source', 'hours', '2027.csv'), csv);
      return dir;
    };
    const copied2026 = () => readFileSync(path.join(KNOWLEDGE_DIR, 'source', 'hours', '2027.csv'), 'utf8').trimEnd().split('\n').slice(1);

    it('is not used while the tab still holds 2026 dates', () => {
      const r = buildKnowledge(withTab2027([header, ...copied2026()].join('\n')), { now });
      expect(r.hours.coverage.end).toBe('2026-12-31');
      expect(r.hours.tabs.find((t) => t.name === '2027')).toMatchObject({ used: false, reason: expect.stringContaining('copy of the 2026 tab') });
    });

    it('are quoted for any 2027 date when every row has its 2027 date, weekday and hours', () => {
      const dir = withTab2027([header, ...datesOf(2027).map(row2027)].join('\n'));
      const r = buildKnowledge(dir, { now });
      expect(r.warnings).toEqual([]);
      expect(r.hours.coverage).toEqual({ start: '2026-01-01', end: '2027-12-31' });
      expect(r.hours.days.find((d) => d.date === '2027-01-01')).toMatchObject({ closed: true, label: "New Year's Day" });
      expect(r.hours.days.find((d) => d.date === '2027-01-02')).toMatchObject({ closed: false, opens: '10:00', closes: '23:00' });
      // The 2026 tab still answers for 2026, and the agent reads both years from the same calendar.
      expect(r.hours.days.find((d) => d.date === '2026-12-26')).toMatchObject({ opens: '11:00', closes: '21:00' });
      const kb = KnowledgeBase.load(dir);
      expect(kb.lookupHours('2027-01-02', now)).toMatchObject({ status: 'current', opens: '10:00', closes: '23:00' });
      expect(kb.hoursFor('Are you open on the 2nd of January 2027?', now)).toBe('Opening hours: Saturday 2 January 2027: 10am to 11pm.');
    });

    it('are refused when the dates were changed but the weekdays and hours were left as copied', () => {
      // 2026 rows with only the year changed: every weekday is off by one, so the hours would be too.
      const shifted = copied2026().map((line) => line.replace(/^2026-/, '2027-'));
      const dir = withTab2027([header, ...shifted].join('\n'));
      const r = buildKnowledge(dir, { now });
      expect(r.hours.coverage.end).toBe('2026-12-31');
      expect(r.hours.tabs.find((t) => t.name === '2027')).toMatchObject({ used: false, reason: expect.stringContaining('DAY column') });
      expect(readFileSync(path.join(dir, 'REVIEW.md'), 'utf8')).toContain('names a different weekday from the date');
    });

    it('can be filled a month at a time: finished rows count, rows still dated 2026 are ignored', () => {
      const january = datesOf(2027).filter((d) => d.startsWith('2027-01')).map(row2027);
      const rest = copied2026().filter((line) => !line.startsWith('2026-01'));
      const dir = withTab2027([header, ...january, ...rest].join('\n'));
      const r = buildKnowledge(dir, { now });
      expect(r.hours.coverage.end).toBe('2027-01-31');
      expect(r.hours.tabs.find((t) => t.name === '2027')).toMatchObject({ used: true, reason: expect.stringContaining('rows dated in another year ignored') });
      const kb = KnowledgeBase.load(dir);
      expect(kb.lookupHours('2027-02-06', now).status).toBe('unknown');
      // The December 2026 rows left in the copy still disagree with the 2026 tab, and the review says so.
      expect(readFileSync(path.join(dir, 'REVIEW.md'), 'utf8')).toContain('2026-12-26: "2027" tab says CLOSED, "2026" tab says 11:00-21:00');
    });

    it('skips a single row whose weekday does not match its date, with a warning', () => {
      const rows = datesOf(2027).map(row2027);
      rows[2] = rows[2].replace(',Sun,', ',Mon,'); // 3 January 2027 is a Sunday
      const r = buildKnowledge(withTab2027([header, ...rows].join('\n')), { now });
      expect(r.hours.days.some((d) => d.date === '2027-01-03')).toBe(false);
      expect(r.warnings).toEqual(['Hours 2027-01-03: DAY says "Mon" but the date is a sun; Chloe will not quote that day.']);
    });
  });
});

describe('compiled knowledge base', () => {
  const kb = KnowledgeBase.load();
  const entry = (tab: string, q: string) => kb.faq.entries.find((e) => e.tab === tab && e.q === q);

  it('holds every tab of the client sheet, with misaligned Go Karting answers on the right questions', () => {
    expect(kb.faq.entries.length).toBeGreaterThan(780);
    expect(new Set(kb.faq.entries.map((e) => e.tab)).size).toBe(18);
    expect(entry('Go Karting', 'What is the minimum age for Super Karts?')?.a).toMatch(/18.*learner's permit/);
    expect(entry('Go Karting', 'What is the minimum age for Sprint Karts?')?.a).toMatch(/12.*140 cm/);
    expect(entry('Go Karting', 'What is the minimum age for Mini Karts?')?.a).toMatch(/4.*95 cm/);
    expect(entry('Go Karting', 'Do I need to arrive early for Go Karting?')?.a).toMatch(/time that you book is your arrival time/);
    expect(kb.faq.entries.some((e) => /Ana's Answer/i.test(e.a))).toBe(false);
  });

  it('fixes dictation errors, wrong numbers and emails', () => {
    const all = kb.faq.entries.map((e) => e.a).join('\n');
    expect(all).not.toMatch(/\bRKS\b|Lesseng|layers tag|freeze lockers|LazeTag|\b878 8741|customer service@|\bservice@lemans/);
    expect(entry('Mini Golf', 'Who should I contact about a Mini Golf booking?')?.a).toContain('(03) 8787 8741');
  });

  it('keeps the core card short and in line with the client answers', () => {
    const card = kb.promptKnowledge(new Date('2026-11-28T02:30:00Z'), 'Australia/Melbourne');
    expect(card).toContain('55 Waterview Close');
    expect(card).toContain('(03) 8787 8741');
    expect(card).toContain('customerservice@lemansgokarts.com.au');
    expect(card).toContain('0.00 BAC');
    expect(card).toContain('Saturday 28 November (today): 10am to 11pm');
    expect(card).toContain('Monday 30 November: closed');
    expect(card).not.toMatch(/11-55|45 minutes before|info@/);
    expect(card.length).toBeLessThan(6500); // about 1,600 tokens
  });
});
