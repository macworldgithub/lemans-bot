/**
 * Retrieval accuracy on knowledge/eval/queries.jsonl: caller-style questions written independently
 * of the knowledge base (by people or a different model), each naming the entry it needs.
 * A hit counts when the retrieved entry is that entry or an equivalent one (the same question in
 * another tab, or the same answer).
 *
 * The caller lines' vectors are cached in knowledge/eval/vectors.* so the hybrid evaluation also
 * runs offline (unit tests); `kb:eval` embeds any new lines first.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { compareKey } from './build.js';
import { KnowledgeBase, RETRIEVAL, type Hit } from './index.js';
import type { FaqEntry } from './schema.js';
import { tokenize } from './text.js';
import { Embedder, readStoredVectors, textKey, writeVectors } from './vectors.js';

export interface EvalCase {
  id: string;
  tab?: string;
  q?: string;
  query: string;
  context?: string;
}

export interface EvalReport {
  mode: 'hybrid' | 'keyword';
  cases: number;
  negatives: number;
  top1: number;
  top3: number;
  /** Questions where the right entry (or an equivalent) is among the answers shown to the model. */
  shown: number;
  /** Questions where nothing at all was shown. */
  nothingShown: number;
  /** Small-talk lines where nothing was shown. */
  negativesClean: number;
  unresolved: number;
  failures: { query: string; context?: string; expected: string; got: string[] }[];
}

function jaccard(x: Set<string>, y: Set<string>): number {
  let inter = 0;
  for (const t of x) if (y.has(t)) inter++;
  return inter / Math.max(1, x.size + y.size - inter);
}

/** Entry id → ids of entries that count as the same answer (same question, or same/near-same answer). */
const equivalenceCache = new WeakMap<KnowledgeBase, Map<string, Set<string>>>();
function equivalenceOf(kb: KnowledgeBase): Map<string, Set<string>> {
  let map = equivalenceCache.get(kb);
  if (map) return map;
  const entries = kb.faq.entries;
  const tokens = entries.map((e) => new Set(tokenize(e.a)));
  const keys = entries.map((e) => compareKey(e.q));
  map = new Map();
  entries.forEach((target, i) => {
    const same = new Set<string>();
    entries.forEach((e, j) => {
      if (i === j || keys[i] === keys[j] || e.a === target.a || jaccard(tokens[i], tokens[j]) >= 0.75) same.add(e.id);
    });
    map!.set(target.id, same);
  });
  equivalenceCache.set(kb, map);
  return map;
}

export function loadEvalCases(knowledgeDir: string): EvalCase[] {
  const file = path.join(knowledgeDir, 'eval', 'queries.jsonl');
  if (!existsSync(file)) throw new Error(`No eval set at ${file}`);
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as EvalCase);
}

const evalText = (c: EvalCase) => KnowledgeBase.embeddingText(c.query, c.context ? [c.context] : []);

/** Cached vectors of the eval lines (undefined for lines not embedded yet). */
export function loadQueryVectors(knowledgeDir: string, cases: EvalCase[]): (Float32Array | undefined)[] {
  const stored = readStoredVectors(path.join(knowledgeDir, 'eval'));
  return cases.map((c) => stored.get(textKey(evalText(c))));
}

/** Embeds eval lines that have no cached vector yet. */
export async function embedQueries(knowledgeDir: string, cases: EvalCase[], embedder: Embedder): Promise<number> {
  const dir = path.join(knowledgeDir, 'eval');
  mkdirSync(dir, { recursive: true });
  const stored = readStoredVectors(dir);
  const texts = [...new Set(cases.map(evalText))];
  const missing = texts.filter((t) => !stored.has(textKey(t, embedder.model, embedder.dims)));
  if (missing.length) {
    const vectors = await embedder.embedMany(missing);
    missing.forEach((t, i) => stored.set(textKey(t, embedder.model, embedder.dims), vectors[i]));
  }
  writeVectors(
    dir,
    texts.map((t) => ({ key: textKey(t, embedder.model, embedder.dims), entry: 'eval', vector: stored.get(textKey(t, embedder.model, embedder.dims))! })),
    embedder.dims,
    embedder.model,
  );
  return missing.length;
}

export function evaluate(kb: KnowledgeBase, cases: EvalCase[], vectors?: (Float32Array | undefined)[]): EvalReport {
  const entries = kb.faq.entries;
  const byId = new Map(entries.map((e) => [e.id, e]));
  const equivalence = equivalenceOf(kb);
  const equivalentTo = (target: FaqEntry) => equivalence.get(target.id)!;
  const semantic = Boolean(vectors && kb.vectors && vectors.some(Boolean));
  const report: EvalReport = {
    mode: semantic ? 'hybrid' : 'keyword',
    cases: 0,
    negatives: 0,
    top1: 0,
    top3: 0,
    shown: 0,
    nothingShown: 0,
    negativesClean: 0,
    unresolved: 0,
    failures: [],
  };
  cases.forEach((c, i) => {
    const earlier = c.context ? [c.context] : [];
    const hits: Hit[] = semantic ? kb.searchWithVector(c.query, earlier, vectors![i], 8) : kb.search(c.query, earlier, 8);
    const shown = kb.selectAnswers(hits, c.query);
    if (c.id === 'NONE') {
      report.negatives++;
      if (!shown.length) report.negativesClean++;
      else report.failures.push({ query: c.query, expected: '(nothing)', got: shown.map((e) => `${e.topic}: ${e.q}`) });
      return;
    }
    const target = byId.get(c.id) ?? entries.find((e) => c.tab !== undefined && c.q !== undefined && e.tab === c.tab && compareKey(e.q) === compareKey(c.q));
    if (!target) {
      report.unresolved++;
      return;
    }
    report.cases++;
    const ok = equivalentTo(target);
    if (hits[0] && ok.has(hits[0].entry.id)) report.top1++;
    if (hits.slice(0, 3).some((h) => ok.has(h.entry.id))) report.top3++;
    if (!shown.length) report.nothingShown++;
    if (shown.some((e) => ok.has(e.id))) report.shown++;
    else report.failures.push({ query: c.query, context: c.context, expected: `${target.topic}: ${target.q}`, got: shown.map((e) => `${e.topic}: ${e.q}`) });
  });
  return report;
}

const pct = (n: number, d: number) => `${((100 * n) / Math.max(1, d)).toFixed(1)}%`;

export function printReport(r: EvalReport, verbose = false) {
  console.log(`Retrieval eval (${r.mode}): ${r.cases} caller questions, ${r.negatives} small-talk lines`);
  console.log(`  right answer ranked first      ${pct(r.top1, r.cases)}`);
  console.log(`  right answer in the top 3      ${pct(r.top3, r.cases)}`);
  console.log(`  right answer shown to Chloe    ${pct(r.shown, r.cases)}  (nothing shown for ${pct(r.nothingShown, r.cases)})`);
  console.log(`  small talk with nothing shown  ${pct(r.negativesClean, r.negatives)}`);
  if (r.unresolved) console.log(`  ${r.unresolved} cases name entries that no longer exist (questions reworded or removed)`);
  if (verbose) {
    for (const f of r.failures) {
      console.log(`\n  "${f.query}"${f.context ? `  (after: "${f.context}")` : ''}\n    expected ${f.expected}\n    shown    ${f.got.join(' | ') || '(nothing)'}`);
    }
  }
}

export async function runEval(knowledgeDir: string, options: { verbose?: boolean; keyword?: boolean; apiKey?: string } = {}): Promise<boolean> {
  const kb = KnowledgeBase.load(knowledgeDir);
  const cases = loadEvalCases(knowledgeDir);
  if (!options.keyword && kb.vectors && options.apiKey) {
    const added = await embedQueries(knowledgeDir, cases, new Embedder({ apiKey: options.apiKey }));
    if (added) console.log(`Embedded ${added} new eval lines.`);
  }
  const vectors = options.keyword ? undefined : loadQueryVectors(knowledgeDir, cases);
  const t0 = performance.now();
  const r = evaluate(kb, cases, vectors);
  console.log(`(${((performance.now() - t0) / cases.length).toFixed(2)} ms per query, search only)`);
  printReport(r, options.verbose);
  const minShown = r.mode === 'hybrid' ? 0.8 : 0.5;
  return r.shown / Math.max(1, r.cases) >= minShown && r.negativesClean / Math.max(1, r.negatives) >= 0.8;
}

// Exported for the knowledge thresholds documentation.
export { RETRIEVAL };
