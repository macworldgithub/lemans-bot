/**
 * Chloe's knowledge base at call time.
 *
 * - promptKnowledge(): the short always-on card (core facts + the next 7 days of opening hours).
 * - contextForAsync(): per caller turn, the client's own answers that match the question (hybrid
 *   semantic + keyword search), the hours for any dates mentioned and matching menu items, as one
 *   compact note (a few hundred tokens). contextFor() is the same with keyword search only.
 * - searchFaq() / lookupHours(): the same data for tools.
 *
 * Everything is read from knowledge/compiled/ (built by `npm run kb:build`) and reloaded when those
 * files change, so a sync applies to the next call without a restart.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { KNOWLEDGE_DIR } from '../paths.js';
import { addDays, HoursCalendar, localDate, localTime, spokenDate } from './calendar.js';
import { Menu } from './menu.js';
import {
  coreFileSchema,
  faqFileSchema,
  hoursFileSchema,
  menuFileSchema,
  type CoreFile,
  type FaqEntry,
  type FaqFile,
  type HoursFile,
  type MenuFile,
} from './schema.js';
import { FaqIndex, type QueryTurn } from './search.js';
import { isCanonical, tokenize } from './text.js';
import { Embedder, VectorStore } from './vectors.js';

export { spokenTime, describeHours } from './calendar.js';
export { Embedder } from './vectors.js';
export type { FaqEntry } from './schema.js';

export interface ConversationTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface KnowledgeContext {
  text: string;
  faqIds: string[];
  hours: boolean;
  menu: boolean;
  /** Whether semantic search took part (false = keyword search only). */
  semantic: boolean;
  /** The opening-hours and menu text in the note, when added. */
  hoursText?: string;
  menuText?: string;
}

/** What one lookup searched and found, so the demo page and monitor can show how Chloe got an answer. */
export interface KnowledgeTrace {
  /** The caller's line that was searched. */
  query: string;
  /** Best candidates first, before the cut-off and the already-given filter. */
  hits: Hit[];
  /** Whether semantic search took part (false = keyword search only). */
  semantic: boolean;
  /** The caller was giving their name, number or email, so no answers were picked. */
  details: boolean;
  /** The note for the model, when anything fitted. */
  context?: KnowledgeContext;
  /** Search time in ms, embedding included. */
  ms: number;
}

const NO_ANSWER =
  'No approved answer matches that question. Say which detail you cannot confirm and offer the email customerservice@lemansgokarts.com.au or the team.';

export interface Hit {
  entry: FaqEntry;
  /** Ranking score: semantic similarity + a small keyword bonus (or the keyword score alone). */
  score: number;
  /** Cosine similarity of the caller's line to the entry's question or phrasings. */
  dense?: number;
  /** Keyword score relative to the best keyword match (0–1). */
  lexical: number;
  /** Share of the caller's (rarity-weighted) words that the entry contains. */
  coverage: number;
}

export interface HoursLookup {
  status: 'current' | 'unknown';
  date: string;
  schedule: 'venue';
  closed?: boolean;
  opens?: string;
  closes?: string;
  closesNextDay?: boolean;
  isOpenNow?: boolean;
  label?: string;
  note?: string;
}

/** Retrieval settings, tuned with `npm run kb:eval`. */
export const RETRIEVAL = {
  /** Keyword-only: the best entry must contain this share of the caller's (rarity-weighted) words. */
  minCoverage: 0.5,
  /** Keyword-only: further entries need this fraction of the best score. */
  relativeScore: 0.62,
  /** Hybrid: weight of the (0–1) keyword score added to the semantic similarity. */
  lexicalWeight: 0.1,
  /** Hybrid: the best entry needs this semantic similarity... */
  minDense: 0.44,
  /** ...or this one when the keywords match strongly too. */
  minDenseWithKeywords: 0.33,
  /** Hybrid: further entries must be within this of the best score. */
  scoreMargin: 0.08,
  maxAnswers: 3,
  /** Earlier caller lines, newest first, and how much they count. */
  contextWeights: [0.4, 0.15],
  /** Lines this short (in words) are embedded together with the previous caller line. */
  followUpWords: 6,
};

const HOURS_INTENT =
  /\b(open|opens|opening|close|closes|closing|closed|shut|hours|what time|trading|tonight|public holidays?|christmas|xmas|boxing day|new years?|easter|anzac day|melbourne cup|kings birthday|labou?r day|australia day|grand final)\b/;

const COMPILED = ['faq.json', 'menu.json', 'hours.json', 'core.json'];

/** "my name's Jake", "mobile is 0412 345 678", "email is ...": the caller is giving details. */
const CONTACT_DETAILS = /\b(my name'?s|my name is|name is|mobile is|number is|my number|my mobile|email is|my email)\b|\b0\d(?:[\s-]?\d){7,9}\b|@\w/i;

export class KnowledgeBase {
  private static cache?: { dir: string; key: string; kb: KnowledgeBase };

  readonly index: FaqIndex;
  readonly calendar: HoursCalendar;
  readonly menu: Menu;
  readonly version: string;
  private readonly byId: Map<string, FaqEntry>;

  constructor(
    readonly faq: FaqFile,
    menu: MenuFile,
    hours: HoursFile,
    readonly core: CoreFile,
    readonly vectors?: VectorStore,
  ) {
    this.index = new FaqIndex(faq.entries);
    this.calendar = new HoursCalendar(hours);
    this.menu = new Menu(menu);
    this.byId = new Map(faq.entries.map((e) => [e.id, e]));
    this.version = [faq.version, menu.version, hours.version, core.version, vectors ? `v${vectors.size}` : 'kw'].join('.');
  }

  /** Loads knowledge/compiled/, reusing the parsed copy until a file changes. */
  static load(dir = KNOWLEDGE_DIR): KnowledgeBase {
    const compiled = path.join(dir, 'compiled');
    const files = [...COMPILED, 'vectors.json', 'vectors.bin'].map((f) => path.join(compiled, f));
    const key = files.map((f) => (existsSync(f) ? `${statSync(f).mtimeMs}` : '-')).join(':');
    if (this.cache && this.cache.dir === dir && this.cache.key === key) return this.cache.kb;
    const read = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
    const faq = faqFileSchema.parse(read(files[0]));
    let vectors = VectorStore.load(compiled);
    // Vectors from an older build (other questions) are ignored rather than trusted.
    if (vectors && faq.entries.some((e) => !vectors!.entryIds.has(e.id))) vectors = undefined;
    const kb = new KnowledgeBase(
      faq,
      menuFileSchema.parse(read(files[1])),
      hoursFileSchema.parse(read(files[2])),
      coreFileSchema.parse(read(files[3])),
      vectors,
    );
    this.cache = { dir, key, kb };
    return kb;
  }

  /** The always-on card: core facts plus this week's opening hours. */
  promptKnowledge(now: Date, timezone = this.calendar.timezone): string {
    const today = localDate(now, timezone);
    return [
      this.core.text,
      '## Opening hours (from the Le Mans calendar; venue hours)',
      this.calendar.week(today, 7),
      `- ${this.calendar.status(now).text}`,
      `- Published hours run to ${spokenDate(this.calendar.coverageEnd, today)}. For any other date use the hours lookup; never guess hours.`,
    ].join('\n');
  }

  /** The text embedded for a caller line: short follow-ups ("and for kids?") carry the previous line. */
  static embeddingText(text: string, earlier: string[] = []): string {
    return earlier[0] && text.trim().split(/\s+/).length <= RETRIEVAL.followUpWords ? `${earlier[0]} ... ${text}` : text;
  }

  /** Keyword-only matches for a caller line (plus earlier lines, newest first, for follow-ups). */
  search(text: string, earlier: string[] = [], limit = 5): Hit[] {
    const turns: QueryTurn[] = [{ text, weight: 1 }];
    earlier.slice(0, RETRIEVAL.contextWeights.length).forEach((t, i) => turns.push({ text: t, weight: RETRIEVAL.contextWeights[i] }));
    const hits = this.index.search(turns, Math.max(limit, 60));
    const top = hits[0]?.score ?? 0;
    return hits.slice(0, limit).map((h) => ({ entry: h.entry, score: h.score, lexical: top ? h.score / top : 0, coverage: h.coverage }));
  }

  /**
   * Hybrid matches: semantic similarity of the caller's line (vector `query`) to every question and
   * phrasing, plus a small keyword bonus. Without a vector it is the keyword search.
   */
  searchWithVector(text: string, earlier: string[], query: Float32Array | undefined, limit = 5): Hit[] {
    if (!query || !this.vectors) return this.search(text, earlier, limit);
    const keyword = this.search(text, earlier, 60);
    const lexical = new Map(keyword.map((h) => [h.entry.id, h]));
    const dense = this.vectors.scores(query);
    const hits: Hit[] = [];
    for (const [id, sim] of dense) {
      const entry = this.byId.get(id);
      if (!entry) continue;
      const k = lexical.get(id);
      hits.push({ entry, dense: sim, lexical: k?.lexical ?? 0, coverage: k?.coverage ?? 0, score: sim + RETRIEVAL.lexicalWeight * (k?.lexical ?? 0) });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  /** Hybrid search; falls back to keywords when the embedding is unavailable or slower than `timeoutMs`. */
  async searchHybrid(text: string, earlier: string[], embedder: Embedder | undefined, limit = 5, timeoutMs?: number): Promise<Hit[]> {
    const query = this.vectors && embedder ? await embedder.embed(KnowledgeBase.embeddingText(text, earlier), timeoutMs) : undefined;
    return this.searchWithVector(text, earlier, query, limit);
  }

  /**
   * The answers worth showing the model for this question (empty when nothing fits well).
   * Pass the caller's line so keyword-only matching can refuse one-word lines ("mate", "all").
   */
  selectAnswers(hits: Hit[], query?: string): FaqEntry[] {
    const top = hits[0];
    if (!top) return [];
    const semantic = top.dense !== undefined;
    if (semantic) {
      const confident = top.dense! >= RETRIEVAL.minDense || (top.dense! >= RETRIEVAL.minDenseWithKeywords && top.coverage >= 0.75);
      if (!confident) return [];
    } else {
      if (top.coverage < RETRIEVAL.minCoverage) return [];
      const tokens = query === undefined ? undefined : [...new Set(tokenize(query))];
      if (tokens && tokens.length < 2 && !(tokens.length === 1 && isCanonical(tokens[0]))) return [];
    }
    const chosen: FaqEntry[] = [];
    const seen = new Set<string>();
    for (const hit of hits) {
      if (chosen.length >= RETRIEVAL.maxAnswers) break;
      const close = semantic ? hit.score >= top.score - RETRIEVAL.scoreMargin : hit.score >= RETRIEVAL.relativeScore * top.score;
      if (hit !== top && !close) break;
      const key = hit.entry.a.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      chosen.push(hit.entry);
    }
    return chosen;
  }

  /** Hours for the dates a caller mentions (or today), when they are asking about hours. */
  hoursFor(text: string, now: Date, previous?: string, timezone = this.calendar.timezone): string | undefined {
    const lower = text.toLowerCase();
    const today = localDate(now, timezone);
    const resolved = this.calendar.resolve(lower, today);
    const asking = HOURS_INTENT.test(lower) || (resolved.dates.length > 0 && previous !== undefined && HOURS_INTENT.test(previous.toLowerCase()));
    if (!asking) return undefined;
    const dates = (resolved.dates.length ? resolved.dates : [today]).slice(0, 7);
    const lines = dates.map((d) => this.calendar.line(d, today));
    // "Open now?" gets the live status; "open on Saturday?" gets the whole day, even when that is today.
    if (resolved.now || /\b(now|still|tonight|today|right now|at the moment)\b/.test(lower)) lines.push(this.calendar.status(now).text);
    return `Opening hours: ${lines.map((l) => l.replace(/\.$/, '')).join('. ')}.`;
  }

  /** A caller giving their name, number or email is not asking a question: no FAQ answers then. */
  private static givesDetails(line: string): boolean {
    return CONTACT_DETAILS.test(line) && !/\?\s*$/.test(line);
  }

  private userLines(turns: ConversationTurn[]): string[] {
    return turns
      .filter((t) => t.role === 'user' && t.text.trim())
      .map((t) => t.text.trim())
      .reverse();
  }

  private compose(
    current: string,
    earlier: string[],
    hits: Hit[],
    options: { now: Date; timezone?: string; exclude?: Set<string>; maxChars?: number },
  ): KnowledgeContext | undefined {
    // Answers the model already has are dropped after ranking, so a weaker match never moves up.
    const answers = KnowledgeBase.givesDetails(current) ? [] : this.selectAnswers(hits, current).filter((e) => !options.exclude?.has(e.id));
    const hours = this.hoursFor(current, options.now, earlier[0], options.timezone);
    const menuMatch = this.menu.match(current);
    const menu = menuMatch ? this.menu.context(menuMatch) : undefined;
    if (!answers.length && !hours && !menu) return undefined;

    const maxChars = options.maxChars ?? 2400;
    const parts: string[] = [];
    const kept: FaqEntry[] = [];
    let size = (hours?.length ?? 0) + (menu?.length ?? 0) + 120;
    for (const e of answers) {
      const line = `${kept.length + 1}. [${e.topic}] ${e.q} -> ${e.a}`;
      if (kept.length && size + line.length > maxChars) break;
      kept.push(e);
      parts.push(line);
      size += line.length;
    }
    const header = "Le Mans answers for the caller's question, best match first. Answer with the one that fits and keep its facts, numbers and conditions (such as \"depending on age and availability\"):";
    let text = [kept.length ? `${header}\n${parts.join('\n')}` : '', hours ?? '', menu ?? '']
      .filter(Boolean)
      .join('\n');
    if (text.length > maxChars) text = `${text.slice(0, maxChars - 3).replace(/\s+\S*$/, '')}...`;
    return {
      text,
      faqIds: kept.map((e) => e.id),
      hours: Boolean(hours),
      menu: Boolean(menu),
      semantic: hits[0]?.dense !== undefined,
      ...(hours ? { hoursText: hours } : {}),
      ...(menu ? { menuText: menu } : {}),
    };
  }

  /**
   * One note for the model about the caller's latest line: matching client answers, hours for
   * dates mentioned, matching menu items. Keyword search only (no network); undefined when nothing
   * relevant was found. `exclude` drops answers the model already has.
   */
  contextFor(
    turns: ConversationTurn[],
    options: { now: Date; timezone?: string; exclude?: Set<string>; maxChars?: number } = { now: new Date() },
  ): KnowledgeContext | undefined {
    const [current, ...earlier] = this.userLines(turns);
    if (!current || !tokenize(current).length) return undefined;
    return this.compose(current, earlier, this.search(current, earlier, 8), options);
  }

  /** contextFor with hybrid (semantic + keyword) search. */
  async contextForAsync(
    turns: ConversationTurn[],
    options: { now: Date; timezone?: string; exclude?: Set<string>; maxChars?: number; embedder?: Embedder; embedTimeoutMs?: number },
  ): Promise<KnowledgeContext | undefined> {
    return (await this.traceAsync(turns, options)).context;
  }

  /** contextForAsync plus what the search found on the way (candidates, scores, timing). */
  async traceAsync(
    turns: ConversationTurn[],
    options: { now: Date; timezone?: string; exclude?: Set<string>; maxChars?: number; embedder?: Embedder; embedTimeoutMs?: number },
  ): Promise<KnowledgeTrace> {
    const started = performance.now();
    const [current, ...earlier] = this.userLines(turns);
    if (!current || !tokenize(current).length) return { query: current ?? '', hits: [], semantic: false, details: false, ms: 0 };
    const hits = await this.searchHybrid(current, earlier, options.embedder, 8, options.embedTimeoutMs);
    const context = this.compose(current, earlier, hits, options);
    return {
      query: current,
      hits,
      semantic: hits[0]?.dense !== undefined,
      details: KnowledgeBase.givesDetails(current),
      context,
      ms: Math.round(performance.now() - started),
    };
  }

  /** Text result for the knowledge search tool. */
  async searchFaq(question: string, now: Date, embedder?: Embedder): Promise<string> {
    return (await this.searchFaqTraced(question, now, embedder)).text;
  }

  /** The knowledge search tool's result, with what the search found. */
  async searchFaqTraced(question: string, now: Date, embedder?: Embedder): Promise<{ text: string; trace: KnowledgeTrace }> {
    const trace = await this.traceAsync([{ role: 'user', text: question }], { now, embedder });
    return { text: trace.context?.text ?? NO_ANSWER, trace };
  }

  /** Venue hours for one date (YYYY-MM-DD) or today. */
  lookupHours(date: string | undefined, now: Date, timezone = this.calendar.timezone): HoursLookup {
    const today = localDate(now, timezone);
    const target = date ?? today;
    const day = this.calendar.get(target);
    if (!day) return { status: 'unknown', date: target, schedule: 'venue' };
    const result: HoursLookup = {
      status: 'current',
      date: target,
      schedule: 'venue',
      closed: day.closed,
      ...(day.opens ? { opens: day.opens, closes: day.closes } : {}),
      ...(day.closesNextDay ? { closesNextDay: true } : {}),
      ...(day.label ? { label: day.label } : {}),
      ...(day.note ? { note: day.note } : {}),
    };
    if (target === today) result.isOpenNow = this.calendar.status(now).open;
    else if (target === addDays(today, -1) && day.closesNextDay) result.isOpenNow = localTime(now, timezone) < (day.closes ?? '00:00');
    return result;
  }
}
