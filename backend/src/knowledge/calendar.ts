/**
 * The client's opening-hours calendar (one row per day) and the date phrases callers use:
 * "tonight", "this arvo", "Saturday", "next weekend", "Boxing Day", "the 5th of December".
 */
import type { HoursDay, HoursFile } from './schema.js';

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*';

/** "15:15" → "3:15pm", "12:00" → "12pm", "00:00" → "midnight". */
export function spokenTime(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  if (h === 0 && m === 0) return 'midnight';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`;
}

export function describeHours(day: HoursDay): string {
  if (day.closed) return 'closed';
  return `${spokenTime(day.opens!)} to ${spokenTime(day.closes!)}${day.closesNextDay ? ' (past midnight)' : ''}`;
}

function utc(date: string): Date {
  return new Date(`${date}T12:00:00Z`);
}

export function addDays(date: string, n: number): string {
  const d = utc(date);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function weekday(date: string): number {
  return utc(date).getUTCDay();
}

export function localDate(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function localTime(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
}

/** "Saturday 28 November" (plus the year when it is not the current one). */
export function spokenDate(date: string, today: string): string {
  const d = utc(date);
  const year = date.slice(0, 4) === today.slice(0, 4) ? '' : ` ${date.slice(0, 4)}`;
  const month = MONTHS[d.getUTCMonth()];
  return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${month[0].toUpperCase()}${month.slice(1)}${year}`;
}

export interface ResolvedDates {
  dates: string[];
  /** The caller asked about right now ("are you open now", "still open"). */
  now: boolean;
}

export class HoursCalendar {
  private readonly byDate = new Map<string, HoursDay>();

  constructor(readonly file: HoursFile) {
    for (const d of file.days) this.byDate.set(d.date, d);
  }

  get timezone(): string {
    return this.file.timezone;
  }

  get(date: string): HoursDay | undefined {
    return this.byDate.get(date);
  }

  get coverageEnd(): string {
    return this.file.coverage.end;
  }

  /** One spoken line for a date. */
  line(date: string, today: string): string {
    const day = this.byDate.get(date);
    const when = `${spokenDate(date, today)}${date === today ? ' (today)' : date === addDays(today, 1) ? ' (tomorrow)' : ''}`;
    if (!day) {
      return date > this.file.coverage.end
        ? `${when}: no opening hours published yet for this date`
        : `${when}: hours not available`;
    }
    const extras = [day.label, day.note].filter(Boolean).join('; ');
    return `${when}: ${describeHours(day)}${extras ? ` (${extras})` : ''}`;
  }

  /** The next `days` days, one line each, for the system prompt. */
  week(today: string, days = 7): string {
    return Array.from({ length: days }, (_, i) => `- ${this.line(addDays(today, i), today)}`).join('\n');
  }

  /** Whether the venue is open at `now`, with a spoken summary. */
  status(now: Date): { open: boolean; text: string } {
    const today = localDate(now, this.timezone);
    const time = localTime(now, this.timezone);
    const day = this.byDate.get(today);
    const yesterday = this.byDate.get(addDays(today, -1));
    if (yesterday && !yesterday.closed && yesterday.closesNextDay && time < yesterday.closes!) {
      return { open: true, text: `Right now (${spokenTime(time)}) the venue is open until ${spokenTime(yesterday.closes!)}.` };
    }
    if (!day) return { open: false, text: `No opening hours are published for today.` };
    if (day.closed) return { open: false, text: `The venue is closed today.` };
    if (time < day.opens!) return { open: false, text: `Right now (${spokenTime(time)}) the venue is closed; it opens at ${spokenTime(day.opens!)} today.` };
    if (day.closesNextDay || time < day.closes!) {
      return { open: true, text: `Right now (${spokenTime(time)}) the venue is open until ${spokenTime(day.closes!)}.` };
    }
    return { open: false, text: `Right now (${spokenTime(time)}) the venue is closed; it closed at ${spokenTime(day.closes!)} today.` };
  }

  /** Dates mentioned in a caller's words, relative to `today` (YYYY-MM-DD, local). */
  resolve(text: string, today: string): ResolvedDates {
    const t = ` ${text.toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9/\- ]+/g, ' ').replace(/\s+/g, ' ')} `;
    const dates: string[] = [];
    const add = (...ds: string[]) => {
      for (const d of ds) if (!dates.includes(d)) dates.push(d);
    };
    const now = /\b(right now|open now|still open|at the moment|currently|open at the moment)\b/.test(t);

    if (/\b(today|tonight|this arvo|this afternoon|this evening|this morning)\b/.test(t) || now) add(today);
    if (/\bday after tomorrow\b/.test(t)) add(addDays(today, 2));
    else if (/\b(tomorrow|tmrw|tomoz)\b/.test(t)) add(addDays(today, 1));

    const nextOf = (wd: number) => addDays(today, (wd - weekday(today) + 7) % 7);
    const weekdayRe = /\b(this |next |coming |on )?(mon|tues|tue|wednes|wed|thurs|thur|thu|fri|satur|sat|sun)(day)?s?\b/g;
    const index: Record<string, number> = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, wednes: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6, satur: 6 };
    for (const m of t.matchAll(weekdayRe)) {
      // Bare abbreviations ("mon" in "c'mon", "sat", "sun") are only days with "day" or a prefix.
      if (!m[3] && !m[1]) continue;
      const first = nextOf(index[m[2]]);
      if (m[1]?.trim() === 'next') add(first === today ? addDays(first, 7) : first, addDays(first, first === today ? 14 : 7));
      else add(first);
    }

    if (/\bweekend\b/.test(t)) {
      const sat = nextOf(6);
      const sun = weekday(today) === 0 ? today : nextOf(0);
      const shift = /\bnext weekend\b/.test(t) ? 7 : 0;
      if (weekday(today) === 0 && !shift) add(today);
      else add(addDays(sat, shift), addDays(sun, shift));
    }
    if (/\bnext week\b/.test(t)) for (let i = 7; i < 14; i++) add(addDays(today, i));
    else if (/\b(this week|the week)\b/.test(t)) for (let i = 0; i < 7; i++) add(addDays(today, i));

    const year = Number(today.slice(0, 4));
    const upcoming = (month: number, day: number, explicitYear?: number) => {
      const make = (y: number) => `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (explicitYear) return make(explicitYear);
      return make(year) >= today ? make(year) : make(year + 1);
    };
    const validDay = (m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31;
    const monthNumber = (name: string) => MONTHS.findIndex((mn) => mn.startsWith(name.slice(0, 3))) + 1;

    for (const m of t.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?: of)? ${MONTH_RE}(?: (\\d{4}))?\\b`, 'g'))) {
      const mo = monthNumber(m[2]);
      if (validDay(mo, Number(m[1]))) add(upcoming(mo, Number(m[1]), m[3] ? Number(m[3]) : undefined));
    }
    for (const m of t.matchAll(new RegExp(`\\b${MONTH_RE} (?:the )?(\\d{1,2})(?:st|nd|rd|th)?\\b(?: (\\d{4}))?`, 'g'))) {
      const mo = monthNumber(m[1]);
      if (validDay(mo, Number(m[2]))) add(upcoming(mo, Number(m[2]), m[3] ? Number(m[3]) : undefined));
    }
    // Numeric dates only with slashes ("28/11"): "7-9pm" or "3.30" are times, not dates.
    for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
      const d = Number(m[1]);
      const mo = Number(m[2]);
      const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : undefined;
      if (validDay(mo, d)) add(upcoming(mo, d, y));
    }
    for (const m of t.matchAll(/\bthe (\d{1,2})(?:st|nd|rd|th)\b/g)) {
      const d = Number(m[1]);
      if (dates.some((x) => Number(x.slice(8)) === d)) continue;
      const thisMonth = Number(today.slice(5, 7));
      let candidate = `${today.slice(0, 8)}${String(d).padStart(2, '0')}`;
      if (candidate < today) {
        const nm = thisMonth === 12 ? 1 : thisMonth + 1;
        candidate = `${thisMonth === 12 ? year + 1 : year}-${String(nm).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
      if (validDay(Number(candidate.slice(5, 7)), d)) add(candidate);
    }

    const fixed: [RegExp, number, number][] = [
      [/\bchristmas eve\b/, 12, 24],
      [/\b(christmas|xmas)( day)?\b(?! eve)/, 12, 25],
      [/\bboxing day\b/, 12, 26],
      [/\b(new years eve|nye)\b/, 12, 31],
      [/\bnew years( day)?\b(?! eve)/, 1, 1],
      [/\baustralia day\b/, 1, 26],
      [/\banzac day\b/, 4, 25],
    ];
    for (const [re, mo, d] of fixed) if (re.test(t)) add(upcoming(mo, d));
    // Movable holidays: find the next calendar day carrying that label.
    const labels: [RegExp, RegExp][] = [
      [/\bmelbourne cup\b/, /^Melbourne Cup/],
      [/\bgood friday\b/, /^Good Friday/],
      [/\beaster\b/, /^Easter/],
      [/\bkings birthday\b/, /^King's Birthday/],
      [/\blabou?r day\b/, /^Labour Day/],
      [/\bgrand final\b/, /^Friday before the AFL/],
    ];
    for (const [spoken, label] of labels) {
      if (!spoken.test(t)) continue;
      const found = this.file.days.filter((d) => d.date >= today && d.label && label.test(d.label)).map((d) => d.date);
      add(...found.slice(0, /\beaster\b/.test(t) ? 3 : 1));
    }
    return { dates: dates.sort(), now };
  }
}
