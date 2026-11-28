/**
 * Local FAQ retrieval: BM25F over each entry's question, caller phrasings, keywords, topic and
 * answer, plus a topic prior so that "can we get a bar tab for the bucks" picks the Bucks tab's
 * answer over the identical Food & Bev question. No network, ~1 ms per query.
 */
import type { FaqEntry } from './schema.js';
import { tokenize } from './text.js';

const FIELDS = [
  { name: 'q', weight: 1.0, b: 0.3 },
  { name: 'alt', weight: 0.75, b: 0.3 },
  { name: 'keywords', weight: 0.5, b: 0.2 },
  { name: 'topic', weight: 0.45, b: 0 },
  { name: 'a', weight: 0.3, b: 0.6 },
] as const;
const K1 = 1.2;

export interface SearchHit {
  entry: FaqEntry;
  score: number;
  /** Share (0–1) of the caller's latest words, weighted by rarity, that this entry contains. */
  coverage: number;
}

/** One caller line; earlier lines get a lower weight so follow-ups ("and for kids?") keep their topic. */
export interface QueryTurn {
  text: string;
  weight: number;
}

interface Doc {
  entry: FaqEntry;
  tf: Map<string, number>[];
  len: number[];
  all: Set<string>;
}

function counts(tokens: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

export class FaqIndex {
  private readonly docs: Doc[];
  private readonly df = new Map<string, number>();
  private readonly avgLen: number[];
  private readonly maxIdf: number;
  /** topic → (token → specificity) built from the topic names. */
  private readonly topicTokens = new Map<string, Map<string, number>>();

  constructor(readonly entries: FaqEntry[]) {
    this.docs = entries.map((entry) => {
      const fieldTokens = [
        tokenize(entry.q),
        tokenize(entry.alt.join(' . ')),
        tokenize(entry.keywords.join(' . ')),
        tokenize(entry.topic),
        tokenize(entry.a),
      ];
      const all = new Set(fieldTokens.flat());
      for (const t of all) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      return { entry, tf: fieldTokens.map(counts), len: fieldTokens.map((t) => t.length), all };
    });
    this.avgLen = FIELDS.map((_, f) => this.docs.reduce((n, d) => n + d.len[f], 0) / Math.max(1, this.docs.length) || 1);
    this.maxIdf = this.idf('\u0000never-seen');

    const owners = new Map<string, Set<string>>();
    for (const topic of new Set(entries.map((e) => e.topic))) {
      for (const t of new Set(tokenize(topic))) owners.set(t, (owners.get(t) ?? new Set()).add(topic));
    }
    for (const topic of new Set(entries.map((e) => e.topic))) {
      const spec = new Map<string, number>();
      for (const t of new Set(tokenize(topic))) spec.set(t, 1 / owners.get(t)!.size);
      this.topicTokens.set(topic, spec);
    }
  }

  idf(token: string): number {
    const n = this.docs.length;
    const df = this.df.get(token) ?? 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  /** How strongly a set of query tokens names each topic (0–1). */
  private topicStrength(tokens: Set<string>): Map<string, number> {
    const out = new Map<string, number>();
    for (const [topic, spec] of this.topicTokens) {
      let hit = 0;
      let total = 0;
      for (const [t, s] of spec) {
        total += s;
        if (tokens.has(t)) hit += s;
      }
      if (hit > 0) out.set(topic, hit / total);
    }
    return out;
  }

  search(turns: QueryTurn[], limit = 5): SearchHit[] {
    if (!turns.length) return [];
    const weights = new Map<string, number>();
    turns.forEach((turn) => {
      for (const t of tokenize(turn.text)) weights.set(t, Math.max(weights.get(t) ?? 0, turn.weight));
    });
    const current = new Set(tokenize(turns[0].text));
    if (!weights.size) return [];

    const currentTopics = this.topicStrength(current);
    const contextTopics = this.topicStrength(new Set(turns.slice(1).flatMap((t) => tokenize(t.text))));
    const currentIdf = [...current].reduce((n, t) => n + Math.min(this.idf(t), this.maxIdf), 0);

    const hits: SearchHit[] = [];
    for (const doc of this.docs) {
      let score = 0;
      for (const [t, qw] of weights) {
        if (!doc.all.has(t)) continue;
        let tfw = 0;
        FIELDS.forEach((field, f) => {
          const tf = doc.tf[f].get(t);
          if (tf) tfw += (field.weight * tf) / (1 - field.b + (field.b * doc.len[f]) / this.avgLen[f]);
        });
        score += qw * this.idf(t) * ((tfw * (K1 + 1)) / (tfw + K1));
      }
      if (score <= 0) continue;
      const topic = doc.entry.topic;
      score *= 1 + 0.35 * (currentTopics.get(topic) ?? 0) + 0.15 * (contextTopics.get(topic) ?? 0);
      let matched = 0;
      for (const t of current) if (doc.all.has(t)) matched += this.idf(t);
      hits.push({ entry: doc.entry, score, coverage: currentIdf ? matched / currentIdf : 0 });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }
}
