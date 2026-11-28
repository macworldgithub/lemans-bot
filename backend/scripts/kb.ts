/**
 * Knowledge base tooling.
 *
 *   npm run kb:sync              download the client's Google Sheets, snapshot every tab, rebuild,
 *                                then write phrasings and vectors for any new questions
 *   npm run kb:sync -- hours     only the opening-hours calendar (safe to run from cron)
 *   npm run kb:build             rebuild knowledge/compiled/ from the snapshots (offline)
 *   npm run kb:expand            write caller phrasings for new questions (OpenAI, cached)
 *   npm run kb:embed             embed new questions and phrasings for semantic search (OpenAI, cached)
 *   npm run kb:eval              measure retrieval accuracy on knowledge/eval/queries.jsonl
 *                                (--keyword: keyword search only, --verbose: list every miss)
 */
import dotenv from 'dotenv';
import path from 'node:path';

import { buildKnowledge, COMPILED_DIR } from '../src/knowledge/build.js';
import { runEval } from '../src/knowledge/eval.js';
import { expandQuestions } from '../src/knowledge/expand.js';
import { readManifest, SOURCE_KEYS, type SourceKey } from '../src/knowledge/snapshot.js';
import { syncSources } from '../src/knowledge/sync.js';
import { Embedder, updateVectors } from '../src/knowledge/vectors.js';
import { KNOWLEDGE_DIR, REPO_ROOT } from '../src/paths.js';

dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });
const apiKey = process.env.OPENAI_API_KEY;

async function sync(keys: SourceKey[]) {
  console.log(`Downloading ${keys.join(', ')}…`);
  const { changed } = await syncSources(KNOWLEDGE_DIR, keys);
  const tabs = (key: SourceKey) => readManifest(KNOWLEDGE_DIR).sources[key]?.tabs.map((t) => t.name.trim()).join(', ');
  for (const key of keys) console.log(`  ${key}: ${changed.includes(key) ? 'changed' : 'no changes'} (${tabs(key)})`);
}

function build(quiet = false) {
  const result = buildKnowledge(KNOWLEDGE_DIR);
  if (!quiet) for (const line of result.summary) console.log(line);
  if (!quiet && result.warnings.length) {
    console.log(`\n${result.warnings.length} warning(s):`);
    for (const w of result.warnings) console.log(`  - ${w}`);
  }
  return result;
}

async function embed() {
  const { faq } = build(true);
  const r = await updateVectors(path.join(KNOWLEDGE_DIR, COMPILED_DIR), faq.entries, new Embedder({ apiKey }));
  console.log(`Semantic vectors: ${r.total} (${r.added} new).`);
}

/** Phrasings and vectors for new questions; skipped with a note when there is no API key. */
async function enrich() {
  if (!apiKey) {
    console.log('\nOPENAI_API_KEY is not set: new questions get no caller phrasings or semantic vectors (keyword search still works).');
    return;
  }
  build(true);
  await expandQuestions(KNOWLEDGE_DIR, { apiKey });
  await embed();
}

async function main() {
  const [command = 'build', ...args] = process.argv.slice(2);
  switch (command) {
    case 'sync': {
      const keys = args.length ? (args as SourceKey[]) : [...SOURCE_KEYS];
      for (const k of keys) if (!SOURCE_KEYS.includes(k)) throw new Error(`Unknown source "${k}" (use ${SOURCE_KEYS.join(', ')})`);
      await sync(keys);
      if (keys.includes('faq')) await enrich();
      build();
      break;
    }
    case 'build':
      build();
      break;
    case 'expand':
      build(true);
      await expandQuestions(KNOWLEDGE_DIR, { apiKey, force: args.includes('--force') });
      await embed();
      build();
      break;
    case 'embed':
      if (!apiKey) throw new Error('OPENAI_API_KEY is needed for kb:embed (set it in the root .env).');
      await embed();
      break;
    case 'eval':
      process.exitCode = (await runEval(KNOWLEDGE_DIR, { verbose: args.includes('--verbose'), keyword: args.includes('--keyword'), apiKey })) ? 0 : 1;
      break;
    default:
      throw new Error(`Unknown command "${command}"`);
  }
}

main().catch((err: Error) => {
  console.error(`\n${err.message}`);
  process.exit(1);
});
