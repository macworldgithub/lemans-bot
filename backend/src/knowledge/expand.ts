/**
 * Caller phrasings for each FAQ question ("doc2query"): an LLM writes how callers might ask each
 * question, once, at build time. Stored in knowledge/expansions.json keyed by the question, so a
 * re-sync only asks about new or reworded questions. Retrieval at call time stays local and fast.
 *
 * Two kinds per question:
 * - alt: five everyday phrasings, plus keywords;
 * - concrete: three phrasings that name real activities, ages or situations, so a general answer
 *   ("Can we combine multiple activities in one party?") is found when a caller asks specifically
 *   ("can the kids do go karts and laser tag at the one party?").
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { COMPILED_DIR, questionHash } from './build.js';
import { expansionsSchema, faqFileSchema, type Expansions } from './schema.js';

const VENUE =
  'Le Mans Entertainment, a venue in Dandenong South, Melbourne with go-karts (super, sprint, rookie, mini and twin karts), Zero Latency free-roam VR, laser tag, glow-in-the-dark mini golf (King Tutt\'s Putt Putt), the Arcadia arcade, food, a sports bar, kids parties, bucks parties, corporate and school groups, and a driver academy.';

const BASE_SYSTEM = `You help a phone receptionist find the right FAQ entry for ${VENUE}
For each FAQ entry, write 5 different ways an Australian caller might ask that question out loud on the phone:
- casual spoken English as speech-to-text would transcribe it, 4 to 18 words each;
- vary the vocabulary: synonyms, slang, and describing the situation instead of naming it;
- mention the activity or event type naturally when the topic implies it;
- each phrasing must still be answered by the entry's answer.
Also list up to 8 extra words or short phrases a caller might use for this question that are not already in the question.
Never answer the questions. Reply with JSON only.`;

const CONCRETE_SYSTEM = `You help a phone receptionist find the right FAQ entry for ${VENUE}
Callers rarely ask in general terms. For each FAQ entry, write 3 more ways a caller might ask it that are CONCRETE:
name specific activities, ages, group types, numbers or situations, the way a real caller with this question would.
Example: "Can we combine multiple activities in one party?" -> "can the kids do go karts and laser tag at the same party".
Example: "What happens if we are running late?" -> "we're stuck in traffic on the Monash, will we miss our race".
Rules: casual spoken Australian English, 5 to 18 words; different from the existing phrasings given; each must still be
answered by the entry's answer (do not invent details that change what is being asked). Never answer. Reply with JSON only.`;

const schemaFor = (fields: Record<string, object>) => ({
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['key', ...Object.keys(fields)], properties: { key: { type: 'string' }, ...fields } },
    },
  },
});
const strings = { type: 'array', items: { type: 'string' } };
const BASE_SCHEMA = schemaFor({ phrasings: strings, keywords: strings });
const CONCRETE_SCHEMA = schemaFor({ concrete: strings });

interface Options {
  apiKey?: string;
  force?: boolean;
  model?: string;
  batchSize?: number;
  concurrency?: number;
  fetchFn?: typeof fetch;
}

type Kind = 'base' | 'concrete';

/** Runs passes until every question has both kinds of phrasings (the model sometimes drops items). */
export async function expandQuestions(knowledgeDir: string, options: Options): Promise<number> {
  if (!options.apiKey) throw new Error('OPENAI_API_KEY is needed for kb:expand (set it in the root .env).');
  let total = 0;
  for (const kind of ['base', 'concrete'] as Kind[]) {
    for (let pass = 0; pass < 4; pass++) {
      const done = await expandPass(knowledgeDir, kind, { ...options, force: pass === 0 && options.force, batchSize: pass === 0 ? options.batchSize : 8 });
      total += done;
      if (!done) break;
    }
  }
  return total;
}

async function expandPass(knowledgeDir: string, kind: Kind, options: Options): Promise<number> {
  const faq = faqFileSchema.parse(JSON.parse(readFileSync(path.join(knowledgeDir, COMPILED_DIR, 'faq.json'), 'utf8')));
  const file = path.join(knowledgeDir, 'expansions.json');
  const expansions: Expansions = existsSync(file) ? expansionsSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : {};

  const todo = new Map<string, { key: string; topic: string; question: string; answer: string; existing?: string[] }>();
  for (const e of faq.entries) {
    const key = questionHash(e.q);
    const have = expansions[key];
    if (kind === 'base' && have && !options.force) continue;
    if (kind === 'concrete' && (!have || (have.concrete && !options.force))) continue;
    todo.set(key, {
      key,
      topic: e.topic,
      question: e.q,
      answer: e.a.length > 300 ? `${e.a.slice(0, 297)}...` : e.a,
      ...(kind === 'concrete' ? { existing: have!.alt } : {}),
    });
  }
  const items = [...todo.values()];
  if (!items.length) return 0;
  const batchSize = options.batchSize ?? 12;
  const batches: (typeof items)[] = [];
  for (let i = 0; i < items.length; i += batchSize) batches.push(items.slice(i, i + batchSize));
  console.log(`Writing ${kind === 'base' ? 'caller' : 'concrete'} phrasings for ${items.length} questions in ${batches.length} batches...`);

  const save = () => {
    const sorted = Object.fromEntries(Object.entries(expansions).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(file, JSON.stringify(sorted, null, 1) + '\n', 'utf8');
  };
  const fetchFn = options.fetchFn ?? fetch;
  const clean = (xs: string[], n: number) => xs.map((p) => p.trim()).filter(Boolean).slice(0, n);
  let done = 0;
  const run = async (batch: (typeof items)[number][]) => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetchFn('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: options.model ?? 'gpt-4.1-mini',
            temperature: 0.7,
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'phrasings', strict: true, schema: kind === 'base' ? BASE_SCHEMA : CONCRETE_SCHEMA },
            },
            messages: [
              { role: 'system', content: kind === 'base' ? BASE_SYSTEM : CONCRETE_SYSTEM },
              { role: 'user', content: JSON.stringify(batch) },
            ],
          }),
          signal: AbortSignal.timeout(120_000),
        });
        if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const body = (await res.json()) as { choices: { message: { content: string } }[] };
        const parsed = JSON.parse(body.choices[0].message.content) as {
          items: { key: string; phrasings?: string[]; keywords?: string[]; concrete?: string[] }[];
        };
        for (const item of parsed.items) {
          const source = todo.get(item.key);
          if (!source) continue;
          if (kind === 'base') {
            expansions[item.key] = { q: source.question, alt: clean(item.phrasings ?? [], 6), keywords: clean(item.keywords ?? [], 8) };
          } else if (expansions[item.key]) {
            expansions[item.key].concrete = clean(item.concrete ?? [], 3);
          }
        }
        done += batch.length;
        save();
        process.stdout.write(`  ${done}/${items.length}\n`);
        return;
      } catch (err) {
        if (attempt === 3) throw err;
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  };
  const queue = [...batches];
  await Promise.all(
    Array.from({ length: Math.min(options.concurrency ?? 4, queue.length) }, async () => {
      for (let b = queue.shift(); b; b = queue.shift()) await run(b);
    }),
  );
  return items.filter((i) => (kind === 'base' ? expansions[i.key] : expansions[i.key]?.concrete)).length;
}
